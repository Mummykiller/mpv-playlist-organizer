local utils = require 'mp.utils'
local url_options = {}
local id_options = {}
local indexed_options = {}
local session_timestamps = {} -- Internal memory for the current session
local unmanaged_fallback_opts = nil -- Global fallback for disconnected launches (track 0 only)
local primed_resume_time = nil
local has_started = false
local handshake_processed = false -- Flag to ensure handshake is only processed once
local last_playlist_index = nil
local last_valid_time_pos = nil
local current_playing_path = nil
local current_playing_id = nil

local ITEM_SPECIFIC_YTDL_KEYS = {
    ["cookies-from-browser"] = true,
    ["cookies"] = true,
    ["user-agent"] = true,
    ["referer"] = true,
    ["add-header"] = true,
    ["extractor-args"] = true,
    ["mark-watched"] = true,
}

local function sanitize_baseline_ytdl_raw(raw_str)
    if not raw_str or raw_str == "" then return "" end
    local kept = {}
    for seg in raw_str:gmatch("[^,]+") do
        local key = seg:match("^%s*([^=]+)")
        if key then
            local clean_key = key:gsub("^%-+", ""):gsub("%s+$", ""):lower()
            if not ITEM_SPECIFIC_YTDL_KEYS[clean_key] then
                table.insert(kept, seg)
            end
        end
    end
    return table.concat(kept, ",")
end

-- Neutral baseline states (never capture Track 1 CLI --referrer, --user-agent, or item cookies)
local initial_ua = "libmpv"
local initial_referrer = ""
local initial_ytdl_raw = sanitize_baseline_ytdl_raw(mp.get_property("ytdl-raw-options") or "")
local initial_ytdl_format = mp.get_property("ytdl-format") or ""
local initial_ytdl = mp.get_property("ytdl") or "yes"
local initial_max_bytes = mp.get_property("demuxer-max-bytes")
local initial_max_back_bytes = mp.get_property("demuxer-max-back-bytes")
local initial_cache_secs = mp.get_property("cache-secs")
local initial_readahead = mp.get_property("demuxer-readahead-secs")
local initial_stream_buffer = mp.get_property("stream-buffer-size")
local initial_lavf_opts = mp.get_property("demuxer-lavf-o") or ""

local function debug_log(msg)
    mp.msg.info("AdaptiveHeaders: " .. msg)
end

local function set_property_if_diff(name, val)
    if val == nil then return end
    local current = mp.get_property(name)
    if tostring(current) ~= tostring(val) then
        mp.set_property(name, val)
    end
end

local function get_user_data_string(prop_name)
    local val = mp.get_property_native(prop_name)
    local from_native = (val ~= nil)
    if not from_native then
        val = mp.get_property(prop_name)
    end
    if val == nil then return nil end
    if type(val) == "boolean" then
        return val and "yes" or "no"
    end
    local s = tostring(val)
    if not from_native and #s >= 2 and s:sub(1, 1) == '"' and s:sub(-1, -1) == '"' then
        local ok, parsed = pcall(utils.parse_json, s)
        if ok and type(parsed) == "string" then
            s = parsed
        else
            s = s:sub(2, -2)
        end
    end
    local lower = s:lower()
    if s == "" or lower == "nil" or lower == "null" or lower == "undefined" then
        return nil
    end
    return s
end

local function url_decode(str)
    if not str or str == "" then return "" end
    return str:gsub("%%(%x%x)", function(h) return string.char(tonumber(h, 16)) end)
end

mp.observe_property("time-pos", "number", function(_, val)
    if val and val > 0 then
        last_valid_time_pos = val
    end
end)

local function save_current_position(event)
    -- Guard: Always use captured file identity, never query mp.get_property("path")
    -- on end-file because MPV has already advanced to the next playlist item.
    local save_path = current_playing_path
    local save_id = current_playing_id
    local time = mp.get_property_number("time-pos") or last_valid_time_pos

    last_valid_time_pos = nil
    current_playing_path = nil
    current_playing_id = nil

    if not save_path or save_path == "" then
        return
    end

    local reason = event and event.reason
    if reason == "eof" then
        -- File reached natural completion (EOF). Reset session memory to 0 to prevent leaking end timestamp
        if save_id and save_id ~= "" then
            session_timestamps[save_id] = 0
        end
        session_timestamps[save_path] = 0
        debug_log("File reached EOF: reset session position to 0 for " .. save_path)
        return
    end

    if time and time > 5 then -- Only save if we are at least 5s in
        if save_id and save_id ~= "" then
            session_timestamps[save_id] = time
        end
        session_timestamps[save_path] = time
        debug_log("Saved position: " .. tostring(time) .. " for " .. save_path)
    end
end

-- Register options from Python
mp.register_script_message("set_url_options", function(url, options_json, index)
    local ok, options = pcall(utils.parse_json, options_json)
    if ok and options then
        url_options[url] = options
        local d_url = url_decode(url)
        if d_url ~= "" then url_options[d_url] = options end
        if options.id then id_options[options.id] = options end
        if index and index ~= "" then indexed_options[tonumber(index)] = options end
    end
end)

mp.register_script_message("remove_item", function(index_str, item_id)
    local idx = tonumber(index_str)
    if idx ~= nil then
        local shifted = {}
        for k, v in pairs(indexed_options) do
            if type(k) == "number" then
                if k < idx then
                    shifted[k] = v
                elseif k > idx then
                    shifted[k - 1] = v
                end
            end
        end
        indexed_options = shifted
    end
    if item_id and item_id ~= "" then
        id_options[item_id] = nil
    end
end)

mp.register_script_message("clear_live_playlist", function(keep_id)
    local active_id = (keep_id and keep_id ~= "") and keep_id or get_user_data_string("user-data/id")
    local kept_opts = active_id and id_options[active_id] or nil
    indexed_options = {}
    id_options = {}
    if kept_opts then
        indexed_options[0] = kept_opts
        if active_id then
            id_options[active_id] = kept_opts
        end
    end
end)

local function safe_read_file(path)
    if utils.read_file then
        return utils.read_file(path)
    end
    local f = io.open(path, "r")
    if not f then return nil end
    local content = f:read("*all")
    f:close()
    return content
end

local function apply_adaptive_settings()
    local path = mp.get_property("path")
    if not path or path == "" then return end

    -- 0. Metadata Handshake (Primary initialization source)
    if not handshake_processed then
        local handshake_path = mp.get_opt("mpv_organizer-handshake")
        if handshake_path and handshake_path ~= "" then
            local content = safe_read_file(handshake_path)
            if content and content ~= "" then
                local ok, data = pcall(utils.parse_json, content)
                if ok and data then
                    local opts = data.lua_options
                    if opts then
                        if opts.id then id_options[opts.id] = opts end
                        url_options[path] = opts
                        if data.playlist_start_index ~= nil then
                            indexed_options[tonumber(data.playlist_start_index)] = opts
                        end
                        unmanaged_fallback_opts = opts -- Fallback restricted to playlist_pos == 0

                        -- Extract resume time from handshake to override MPV memory immediately
                        if opts.resume_time then
                            primed_resume_time = tonumber(opts.resume_time)
                            debug_log("Handshake resume time found: " .. tostring(primed_resume_time))
                        end

                        debug_log("Handshake successful. Project root: " .. (data.project_root or "unknown"))

                        -- Populate unmanaged context if needed
                        if data.project_root then mp.set_property_native("user-data/project-root", data.project_root) end
                        if data.folder_id then mp.set_property_native("user-data/folder-id", data.folder_id) end
                        if data.original_url then mp.set_property_native("user-data/original-url", data.original_url) end
                        if data.cookies_browser then mp.set_property_native("user-data/cookies-browser", data.cookies_browser) end
                        if data.is_unmanaged ~= nil then mp.set_property_native("user-data/is-unmanaged", data.is_unmanaged and "yes" or "no") end
                    end
                end
            end
        end
        handshake_processed = true
    end

    -- 1. Extract Solid ID
    local previous_id = get_user_data_string("user-data/id") or ""
    local current_index = mp.get_property_number("playlist-pos")
    local solid_id = path:match("[#&]mpv_organizer_id=([^#&]+)")
    if solid_id then
        mp.set_property_native("user-data/id", solid_id)
    else
        -- CRITICAL: If no ID in path, we MUST clear the previous one to prevent leakage
        mp.set_property_native("user-data/id", "")
    end

    -- 2. Hot-Swap / Race Condition Recovery
    local hs_raw = mp.get_property_native("user-data/hot-swap-options")
    if hs_raw == nil then
        hs_raw = mp.get_property("user-data/hot-swap-options")
    end
    local hs_opts = nil
    local is_hot_swap = false
    if type(hs_raw) == "table" then
        hs_opts = hs_raw
        is_hot_swap = true
    elseif type(hs_raw) == "string" then
        local trimmed = hs_raw:gsub("^%s*(.-)%s*$", "%1")
        local lower = trimmed:lower()
        if trimmed ~= "" and lower ~= "nil" and lower ~= "null" and lower ~= "undefined" and trimmed ~= '""' then
            is_hot_swap = true
            local ok, parsed = pcall(utils.parse_json, trimmed)
            if ok and type(parsed) == "table" then
                hs_opts = parsed
            elseif ok and type(parsed) == "string" then
                local ok2, parsed2 = pcall(utils.parse_json, parsed)
                if ok2 and type(parsed2) == "table" then
                    hs_opts = parsed2
                else
                    mp.msg.error("AdaptiveHeaders: Failed to parse hot-swap-options. Raw value: '" .. tostring(hs_raw) .. "'")
                end
            else
                mp.msg.error("AdaptiveHeaders: Failed to parse hot-swap-options. Raw value: '" .. tostring(hs_raw) .. "'. Error: " .. tostring(parsed))
            end
        end
    end

    if is_hot_swap then
        if hs_opts then
            if hs_opts.id then
                id_options[hs_opts.id] = hs_opts
                mp.set_property_native("user-data/id", hs_opts.id)
            end
            url_options[path] = hs_opts
        end
        mp.set_property_native("user-data/hot-swap-options", "")
    end

    -- PROTECTION: Resolution Pass Detection (capture and restore ID before resolving options)
    local id_in_path = path:match("[#&]mpv_organizer_id=([^#&]+)")
    local is_resolution_pass = (id_in_path == nil and not is_hot_swap and previous_id ~= "" and current_index == last_playlist_index)
    if is_resolution_pass then
        mp.set_property_native("user-data/id", previous_id)
    end
    last_playlist_index = current_index

    -- Capture primed resume values BEFORE state reset clears them
    local sync_primed = get_user_data_string("user-data/primed-resume-time")
    local saved_primed_resume = primed_resume_time

    -- 3. Clean up previous state (Full Reset to Neutral Defaults)
    -- ONLY reset if this is NOT the very first load of the process,
    -- or if we are performing a hot-swap (item change).
    -- This prevents wiping out command-line cookies/headers on startup.
    if has_started or is_hot_swap then
        debug_log("Cleaning up previous state...")
        set_property_if_diff("user-agent", initial_ua)
        set_property_if_diff("referrer", initial_referrer)
        set_property_if_diff("http-header-fields", "")
        set_property_if_diff("cookies-file", "")
        set_property_if_diff("ytdl-raw-options", initial_ytdl_raw)
        set_property_if_diff("ytdl-format", initial_ytdl_format)
        set_property_if_diff("ytdl", initial_ytdl)
        set_property_if_diff("demuxer-lavf-o", initial_lavf_opts)

        -- Reset metadata strictly (preserve session-level folder-id, project-root, and is-unmanaged unless overridden in opts)
        mp.set_property_native("user-data/original-url", nil)
        mp.set_property_native("user-data/is-youtube", "no")
        mp.set_property_native("user-data/marked-as-watched", "no")
        mp.set_property_native("user-data/cookies-browser", "")

        -- Reset Start Time to prevent leakage from previous file
        mp.set_property("start", "none")
        mp.set_property_native("user-data/primed-resume-time", "")
        primed_resume_time = nil -- Consume Lua global early during reset
        last_valid_time_pos = nil
        current_playing_path = nil
        current_playing_id = nil

        -- Reset Buffering to Launch Defaults
        set_property_if_diff("demuxer-max-bytes", initial_max_bytes)
        set_property_if_diff("demuxer-max-back-bytes", initial_max_back_bytes)
        if initial_cache_secs ~= nil then
            set_property_if_diff("cache-secs", tostring(initial_cache_secs))
        end
        if initial_readahead ~= nil then
            set_property_if_diff("demuxer-readahead-secs", tostring(initial_readahead))
        end
        set_property_if_diff("stream-buffer-size", initial_stream_buffer)
        set_property_if_diff("cache", "auto")
    end

    has_started = true

    -- 4. Resolve Options
    local item_id = get_user_data_string("user-data/id")
    local stripped_path = path:gsub("[#&]mpv_organizer_id=[^#&]+", "")

    -- Strictly use ID, URL, or playlist index. Fallback to unmanaged_fallback_opts ONLY for unmanaged track 0.
    local is_unmanaged_session = (get_user_data_string("user-data/is-unmanaged") == "yes")
    local playlist_pos = current_index or mp.get_property_number("playlist-pos")
    local opts = (item_id and id_options[item_id]) or
                 url_options[stripped_path] or
                 url_options[path] or
                 (playlist_pos and indexed_options[playlist_pos]) or
                 (is_unmanaged_session and playlist_pos == 0 and unmanaged_fallback_opts or nil)

    if not opts then
        debug_log("No options found for path: " .. path .. " (ID: " .. tostring(item_id) .. ")")
    else
        debug_log("Resolved options for " .. (opts.title or path))
        if (not item_id or item_id == "") and opts.id and opts.id ~= "" then
            item_id = opts.id
            mp.set_property_native("user-data/id", item_id)
        end
    end

    -- --- ITEM-SPECIFIC RESUME LOGIC ---
    local final_resume_time = nil

    -- Priority 1: Synchronous Primed Resume Time (from Python IPC)
    if sync_primed and sync_primed ~= "" then
        final_resume_time = tonumber(sync_primed)
        debug_log("Sync primed resume time found: " .. tostring(final_resume_time))
    end

    -- Priority 2: Session Memory
    if final_resume_time == nil then
        local session_time = (item_id and session_timestamps[item_id]) or session_timestamps[path]
        if session_time then
            final_resume_time = session_time
            debug_log("Session memory found: resuming at " .. tostring(session_time))
        end
    end

    -- Priority 3: Global Handshake Resume Time (One-time use)
    if final_resume_time == nil and saved_primed_resume then
        final_resume_time = saved_primed_resume
        debug_log("Handshake resume time applied: " .. tostring(final_resume_time))
    end

    -- Priority 4: Metadata Registry
    if final_resume_time == nil and opts and opts.resume_time then
        final_resume_time = tonumber(opts.resume_time)
        if final_resume_time then
            debug_log("Metadata resume time found: " .. tostring(final_resume_time))
        end
    end

    if final_resume_time == nil then
        if is_resolution_pass then
            debug_log("Resolution pass detected. Preserving previous start time.")
        else
            -- Fresh load with no saved time: force 0
            final_resume_time = 0
        end
    end

    -- 5. Apply UI/State features (Titles & Resume)
    if opts and opts.title and opts.title ~= "" then
        set_property_if_diff("title", opts.title)
        set_property_if_diff("force-media-title", opts.title)
    end

    if final_resume_time ~= nil then
        mp.set_property("file-local-options/resume-playback", "no")
        mp.set_property("start", final_resume_time)
        debug_log("Applied final resume time: " .. tostring(final_resume_time))

        -- CLEAR PRIMED DATA: Only if we are NOT a YT unresolved URL (which will reload)
        local is_yt_unresolved = path:find("youtube%.com/watch") or path:find("youtu%.be/") or path:find("youtube%.com/shorts/") or path:find("youtube%.com/live/")
        if not is_yt_unresolved then
            mp.set_property_native("user-data/primed-resume-time", "")
            primed_resume_time = nil -- Consume Lua global
        end
    end

    if not opts then return end

    -- 5.5. Apply YTDL state
    local target_ytdl = opts.use_ytdl_mpv and "yes" or "no"
    debug_log("Setting YTDL to: " .. target_ytdl .. " (from use_ytdl_mpv=" .. tostring(opts.use_ytdl_mpv) .. ")")
    set_property_if_diff("ytdl", target_ytdl)

    -- 6. ALWAYS apply Authentication Headers (Essential for connection)
    if opts.headers then
        local h_list = {}
        for k, v in pairs(opts.headers) do
            if type(k) == "string" and type(v) == "string" then
                local clean_k = k:gsub("[\r\n]", "")
                local clean_v = v:gsub("[\r\n]", "")
                if clean_k ~= "" then
                    local kl = clean_k:lower()
                    if kl == "user-agent" then
                        debug_log("Setting User-Agent: " .. clean_v)
                        set_property_if_diff("user-agent", clean_v)
                    elseif kl == "referer" then
                        debug_log("Setting Referrer: " .. clean_v)
                        set_property_if_diff("referrer", clean_v)
                    else
                        debug_log("Adding to http-header-fields: " .. clean_k .. ": " .. clean_v)
                        table.insert(h_list, clean_k .. ": " .. clean_v)
                    end
                end
            end
        end
        if #h_list > 0 then mp.set_property_native("http-header-fields", h_list) end
    end

    -- 7. TARGETED BYPASS CHECK (gated on not opts.use_ytdl_mpv)
    local targeted = opts.targeted_defaults or "none"
    local is_yt = path:find("youtube%.com") or path:find("youtu%.be")
        or (opts.original_url and (opts.original_url:find("youtube%.com") or opts.original_url:find("youtu%.be")))
        or opts.is_youtube
    local bypass_active = false

    -- ACCURATE SEEKING (Fixes AAC "illegal icc" / "iid_mode 6" errors in Anime)
    if targeted == 'animepahe' then
        set_property_if_diff("hr-seek", "yes")
        debug_log("Accurate seeking enabled for AnimePahe.")
    else
        set_property_if_diff("hr-seek", "no")
    end

    if not opts.use_ytdl_mpv then
        if targeted == 'animepahe' and (path:find("kwik%.cx") or path:find("owocdn%.top") or path:find("uwucdn%.top")) then
            bypass_active = true
        elseif targeted == 'all-none-yt' and not is_yt then
            bypass_active = true
        end
    end

    if bypass_active then
        debug_log("True Native Bypass active. Using native MPV networking for speed.")
        local persistence = "1"
        if opts.http_persistence == "off" then persistence = "0"
        elseif opts.http_persistence == "auto" and opts.disable_http_persistent then persistence = "0" end

        local reconnect_val = (opts.enable_reconnect ~= false) and "1" or "0"
        local r_delay = tonumber(opts.reconnect_delay) or 4

        local lp = string.format(
            "http_persistent=%s,reconnect=%s,reconnect_streamed=1,reconnect_on_network_error=1,reconnect_delay_max=%d,analyzeduration=%s,probesize=%s",
            persistence, reconnect_val, math.floor(r_delay), tostring(opts.analyzeduration or 0), tostring(opts.probesize or 32)
        )
        set_property_if_diff("demuxer-lavf-o", lp)
    else
        -- 8. Apply YTDL & Networking Overrides (Extractor-backed or non-bypassed streams)
        local ytdl_opts = opts.ytdl_raw_options or initial_ytdl_raw

        if opts.cookies_browser and opts.cookies_browser ~= "" and opts.cookies_browser ~= "None" then
            local browser_flag = "cookies-from-browser=" .. opts.cookies_browser
            if ytdl_opts == "" then
                ytdl_opts = browser_flag
            elseif not ytdl_opts:find("cookies%-from%-browser") then
                ytdl_opts = ytdl_opts .. "," .. browser_flag
            end
        end

        if opts.cookies_file and opts.cookies_file ~= "" then
            set_property_if_diff("cookies-file", opts.cookies_file)
        end

        if ytdl_opts ~= "" then
            set_property_if_diff("ytdl-raw-options", ytdl_opts)
        end

        if opts.ytdl_format then set_property_if_diff("ytdl-format", opts.ytdl_format) end

        if not opts.disable_network_overrides then
            local persistence = "1"
            if opts.http_persistence == "off" then persistence = "0"
            elseif opts.http_persistence == "auto" and opts.disable_http_persistent then persistence = "0" end

            local reconnect_val = (opts.enable_reconnect ~= false) and "1" or "0"
            local r_delay = tonumber(opts.reconnect_delay) or 4
            local lp = string.format(
                "http_persistent=%s,reconnect=%s,reconnect_streamed=1,reconnect_on_network_error=1,reconnect_delay_max=%d",
                persistence, reconnect_val, math.floor(r_delay)
            )
            set_property_if_diff("demuxer-lavf-o", lp)
        end
    end

    -- Apply Buffering & Cache in BOTH bypass and standard branches
    if opts.enable_cache == false then
        set_property_if_diff("cache", "no")
        debug_log("Buffering disabled by user setting.")
    else
        if opts.demuxer_max_bytes then set_property_if_diff("demuxer-max-bytes", opts.demuxer_max_bytes) end
        if opts.demuxer_max_back_bytes then set_property_if_diff("demuxer-max-back-bytes", opts.demuxer_max_back_bytes) end
        if opts.cache_secs then set_property_if_diff("cache-secs", tostring(opts.cache_secs)) end
        if opts.demuxer_readahead_secs then set_property_if_diff("demuxer-readahead-secs", tostring(opts.demuxer_readahead_secs)) end
        if opts.stream_buffer_size then set_property_if_diff("stream-buffer-size", opts.stream_buffer_size) end
    end

    -- 9. Misc context
    if opts.project_root and opts.project_root ~= "" then mp.set_property_native("user-data/project-root", opts.project_root) end
    if opts.folder_id then mp.set_property_native("user-data/folder-id", opts.folder_id) end
    if opts.is_unmanaged ~= nil then mp.set_property_native("user-data/is-unmanaged", opts.is_unmanaged and "yes" or "no") end
    if opts.cookies_browser then mp.set_property_native("user-data/cookies-browser", opts.cookies_browser) end
    if opts.original_url then mp.set_property_native("user-data/original-url", opts.original_url) end
end

mp.add_hook("on_load", -100, function()
    local ok, err = pcall(apply_adaptive_settings)
    if not ok then
        mp.msg.error("AdaptiveHeaders: Error in on_load hook: " .. tostring(err))
    end
end)

mp.register_event("end-file", save_current_position)

local function on_file_loaded()
    -- Capture the active file identity once loading has succeeded
    current_playing_path = mp.get_property("path")
    current_playing_id = get_user_data_string("user-data/id")
    -- Final cleanup of primed data once playback has actually started
    mp.set_property_native("user-data/primed-resume-time", "")
    primed_resume_time = nil
end

mp.register_event("file-loaded", on_file_loaded)
