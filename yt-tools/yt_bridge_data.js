/**
 * Pure stateless data normalization, validation, and settings-merge helpers
 * for the ISOLATED-world Shinku YouTube Tools bridge.
 */
(function (root) {
  "use strict";

  if (root.SHINKU_YT_BRIDGE_DATA) {
    return;
  }

  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const VALID_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
  const ALLOWED_THUMBNAIL_HOSTS = new Set(["i.ytimg.com", "i9.ytimg.com"]);
  const ALLOWED_VIDEO_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"]);
  const MAX_THUMBNAIL_URL_LEN = 256;
  const MAX_VIDEO_URL_LEN = 512;

  function isValidVideoId(id) {
    return typeof id === "string" && VALID_VIDEO_ID_RE.test(id) && !FORBIDDEN_KEYS.has(id);
  }

  function isAllowedThumbnailUrl(value) {
    if (typeof value !== "string" || !value || value.length > MAX_THUMBNAIL_URL_LEN) return false;
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== "https:") return false;
      if (parsed.username || parsed.password || parsed.port) return false;
      return ALLOWED_THUMBNAIL_HOSTS.has(parsed.hostname.toLowerCase());
    } catch (_err) {
      return false;
    }
  }

  function isAllowedYouTubeUrl(value) {
    if (typeof value !== "string" || !value || value.length > MAX_VIDEO_URL_LEN) return false;
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== "https:") return false;
      if (parsed.username || parsed.password || parsed.port) return false;
      return ALLOWED_VIDEO_HOSTS.has(parsed.hostname.toLowerCase());
    } catch (_err) {
      return false;
    }
  }

  function parseFiniteNumber(raw) {
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : Number.NaN;
    if (typeof raw === "string" && raw.trim() !== "") {
      const n = Number(raw);
      return Number.isFinite(n) ? n : Number.NaN;
    }
    return Number.NaN;
  }

  function extractVideoId(urlStr) {
    try {
      const fallbackHref = root.location && typeof root.location.href === "string" ? root.location.href : "";
      const url = new URL(urlStr || fallbackHref);
      if (url.pathname === "/watch") {
        return url.searchParams.get("v") || null;
      }
      if (url.pathname.startsWith("/shorts/")) {
        return url.pathname.split("/")[2] || null;
      }
      if (url.pathname.startsWith("/live/")) {
        return url.pathname.split("/")[2] || null;
      }
      if (url.pathname.startsWith("/embed/")) {
        return url.pathname.split("/")[2] || null;
      }
      return null;
    } catch (_err) {
      return null;
    }
  }

  function getDefaults() {
    return root.SHINKU_YT_DEFAULTS || {};
  }

  /**
   * Deep-merge saved settings with SHINKU_YT_DEFAULTS so newly added keys
   * are populated without overwriting existing user preferences.
   */
  function mergeSettingsWithDefaults(saved) {
    const defaults = getDefaults();
    const source = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
    const merged = {};
    let changed = !saved || typeof saved !== "object" || Array.isArray(saved);

    for (const category of Object.keys(defaults)) {
      if (FORBIDDEN_KEYS.has(category)) continue;
      const defCat = defaults[category];
      const savedCat =
        Object.prototype.hasOwnProperty.call(source, category) &&
        source[category] &&
        typeof source[category] === "object" &&
        !Array.isArray(source[category])
          ? source[category]
          : null;
      if (!savedCat) {
        changed = true;
      }
      merged[category] = {};
      for (const key of Object.keys(defCat)) {
        if (FORBIDDEN_KEYS.has(key)) continue;
        if (savedCat && Object.prototype.hasOwnProperty.call(savedCat, key) && savedCat[key] !== undefined) {
          merged[category][key] = savedCat[key];
        } else if (
          category === "video-player-settings" &&
          key === "video-settings" &&
          savedCat &&
          Object.prototype.hasOwnProperty.call(savedCat, "Video-settings") &&
          savedCat["Video-settings"] !== undefined
        ) {
          merged[category][key] = savedCat["Video-settings"];
          changed = true;
        } else {
          merged[category][key] = defCat[key];
          changed = true;
        }
      }
      // Preserve any extra keys from savedCat (except migrated legacy Video-settings)
      if (savedCat) {
        for (const key of Object.keys(savedCat)) {
          if (FORBIDDEN_KEYS.has(key)) {
            changed = true;
            continue;
          }
          if (category === "video-player-settings" && key === "Video-settings") {
            continue;
          }
          if (!Object.prototype.hasOwnProperty.call(merged[category], key)) {
            merged[category][key] = savedCat[key];
          }
        }
      }
    }

    for (const category of Object.keys(source)) {
      if (FORBIDDEN_KEYS.has(category)) {
        changed = true;
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(merged, category)) {
        const rawCat = source[category];
        if (rawCat && typeof rawCat === "object" && !Array.isArray(rawCat)) {
          const cleanCat = {};
          for (const key of Object.keys(rawCat)) {
            if (FORBIDDEN_KEYS.has(key)) {
              changed = true;
              continue;
            }
            cleanCat[key] = rawCat[key];
          }
          merged[category] = cleanCat;
        } else {
          merged[category] = rawCat;
        }
      }
    }

    return { merged, changed };
  }

  function normalizeChannelRulesObject(raw) {
    const out = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return out;
    }
    for (const [k, v] of Object.entries(raw)) {
      if (FORBIDDEN_KEYS.has(k) || !v || typeof v !== "object" || Array.isArray(v)) continue;
      out[k] = v;
    }
    return out;
  }

  function normalizeShadowResumeObject(raw, settings = null) {
    const out = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return out;
    }
    const cfg = settings?.["shadow-resume-settings"] || {};
    const parsedRetention = parseFiniteNumber(cfg["shadow-resume-retention-days"]);
    const retentionDays = Number.isFinite(parsedRetention) ? Math.min(90, Math.max(1, parsedRetention)) : 7;
    const parsedCompletedRetention = parseFiniteNumber(cfg["shadow-resume-completed-retention-days"]);
    const completedRetentionDays = Number.isFinite(parsedCompletedRetention)
      ? Math.min(30, Math.max(0, parsedCompletedRetention))
      : 3;
    const now = Date.now();
    const activeCutoffMs = now - retentionDays * 86400 * 1000;
    const completedCutoffMs = now - completedRetentionDays * 86400 * 1000;

    for (const [k, item] of Object.entries(raw)) {
      if (!isValidVideoId(k) || !item || typeof item !== "object" || Array.isArray(item)) continue;
      const time = Number(item.time);
      const duration = Number(item.duration);
      const updatedAt = Number(item.updatedAt);
      if (
        !Number.isFinite(time) ||
        time < 0 ||
        !Number.isFinite(duration) ||
        duration < 0 ||
        !Number.isFinite(updatedAt) ||
        updatedAt <= 0
      ) {
        continue;
      }
      if (item.completed === true) {
        if (completedRetentionDays <= 0) continue;
        const completedAt =
          Number.isFinite(Number(item.completedAt)) && Number(item.completedAt) > 0
            ? Number(item.completedAt)
            : updatedAt;
        if (completedAt < completedCutoffMs) continue;
        out[k] = { videoId: k, time, duration, updatedAt, completed: true, completedAt };
      } else {
        if (updatedAt < activeCutoffMs) continue;
        const title =
          typeof item.title === "string" ? item.title.replace(/\s+/g, " ").trim().slice(0, 120) : "";
        const entry = { videoId: k, time, duration, updatedAt };
        if (title) entry.title = title;
        out[k] = entry;
      }
    }
    return out;
  }

  function normalizeLibraryObject(rawLibrary) {
    const out = {};
    if (Array.isArray(rawLibrary)) {
      for (const item of rawLibrary) {
        if (!item || typeof item !== "object") continue;
        const vid = String(item.id || item.videoId || "");
        if (!vid || FORBIDDEN_KEYS.has(vid)) continue;
        out[vid] = { ...item, id: vid, videoId: vid };
      }
      return out;
    }
    if (rawLibrary && typeof rawLibrary === "object") {
      for (const [k, item] of Object.entries(rawLibrary)) {
        if (FORBIDDEN_KEYS.has(k) || !item || typeof item !== "object" || Array.isArray(item)) continue;
        const vid = String(item.id || item.videoId || k);
        if (!vid || FORBIDDEN_KEYS.has(vid)) continue;
        out[k] = item;
      }
    }
    return out;
  }

  function pickSanitizedEntryFields(source) {
    const clean = {};
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      return clean;
    }
    const stringFields = [
      ["title", 500],
      ["channel", 200],
      ["uploader", 200],
      ["author", 200],
      ["status", 64],
      ["note", 2000]
    ];
    for (const [field, maxLen] of stringFields) {
      if (Object.prototype.hasOwnProperty.call(source, field) && typeof source[field] === "string") {
        clean[field] = source[field].slice(0, maxLen);
      }
    }
    if (Object.prototype.hasOwnProperty.call(source, "thumbnail") && isAllowedThumbnailUrl(source.thumbnail)) {
      clean.thumbnail = source.thumbnail;
    }
    if (Object.prototype.hasOwnProperty.call(source, "url") && isAllowedYouTubeUrl(source.url)) {
      clean.url = source.url;
    }
    for (const numField of ["currentTime", "duration"]) {
      if (Object.prototype.hasOwnProperty.call(source, numField)) {
        const num = Number(source[numField]);
        if (Number.isFinite(num) && num >= 0) {
          clean[numField] = num;
        }
      }
    }
    if (Object.prototype.hasOwnProperty.call(source, "progress")) {
      const prog = Number(source.progress);
      if (Number.isFinite(prog) && prog >= 0 && prog <= 100) {
        clean.progress = prog;
      }
    }
    for (const boolField of ["done", "pinned"]) {
      if (Object.prototype.hasOwnProperty.call(source, boolField) && typeof source[boolField] === "boolean") {
        clean[boolField] = source[boolField];
      }
    }
    if (Object.prototype.hasOwnProperty.call(source, "doneAt")) {
      if (source.doneAt === null) {
        clean.doneAt = null;
      } else {
        const num = Number(source.doneAt);
        if (Number.isFinite(num) && num > 0) {
          clean.doneAt = num;
        }
      }
    }
    for (const tsField of ["addedAt", "updatedAt", "lastWatched", "timestamp"]) {
      if (Object.prototype.hasOwnProperty.call(source, tsField)) {
        const num = Number(source[tsField]);
        if (Number.isFinite(num) && num > 0) {
          clean[tsField] = num;
        }
      }
    }
    return clean;
  }

  root.SHINKU_YT_BRIDGE_DATA = {
    FORBIDDEN_KEYS,
    isValidVideoId,
    isAllowedThumbnailUrl,
    isAllowedYouTubeUrl,
    parseFiniteNumber,
    extractVideoId,
    mergeSettingsWithDefaults,
    normalizeChannelRulesObject,
    normalizeShadowResumeObject,
    normalizeLibraryObject,
    pickSanitizedEntryFields
  };
})(globalThis);
