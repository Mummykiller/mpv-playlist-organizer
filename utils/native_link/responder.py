from typing import Any, Dict, Optional

def _snake_to_camel(snake_str: str) -> str:
    """Converts snake_case to camelCase."""
    if snake_str in ("request_id", "url", "m3u8") or "://" in snake_str:
        return snake_str # Preserve for nativeConnection.js and URL cache keys
    if '_' not in snake_str:
        return snake_str
    components = snake_str.split('_')
    return components[0] + ''.join(x.title() for x in components[1:])

SUBTREE_PRESERVE_KEYS = {
    "youtube_tools",
    "youtubeTools",
    "shinku_library",
    "shinkuLibrary",
    "shinku_extension_settings",
    "shinkuExtensionSettings",
}


FORBIDDEN_KEYS = {"__proto__"}

_MAP_CONTAINER_KEYS = frozenset({
    "folders", "headers", "http_headers", "httpHeaders", "domains"
})


class PreservedKeys(dict):
    """Marker dict whose keys must NOT be re-translated (e.g. raw imported JSON)."""


class PreservedList(list):
    """Marker list whose elements must NOT be re-translated (e.g. list-root JSON imports)."""


class TranslatedEnvelope(dict):
    """Marker dict indicating an envelope has already been key-translated by responder."""


class PreservedPayload:
    """Factory/marker preserving both dict and list payloads across key-translation passes."""

    def __new__(cls, value: Any) -> Any:
        if isinstance(value, dict):
            return PreservedKeys(value)
        if isinstance(value, list):
            return PreservedList(value)
        return value

    @staticmethod
    def is_preserved(value: Any) -> bool:
        return isinstance(value, (PreservedKeys, PreservedList))


def _translate_keys(
    data: Any,
    parent_key: Optional[str] = None,
    preserve_subtree: bool = False,
    is_map_container: bool = False,
) -> Any:
    """Recursively translates snake_case keys to camelCase for JS."""
    if isinstance(data, (PreservedKeys, PreservedList, TranslatedEnvelope)):
        return data
    if isinstance(data, dict):
        new_dict = {}
        preserve_immediate_keys = preserve_subtree or is_map_container
        for k, v in data.items():
            if isinstance(k, str) and k in FORBIDDEN_KEYS:
                continue
            if preserve_immediate_keys or not isinstance(k, str) or "://" in k:
                new_key = k
            else:
                new_key = _snake_to_camel(k)
            if isinstance(new_key, str) and new_key in FORBIDDEN_KEYS:
                continue

            next_preserve_subtree = preserve_subtree or (k in SUBTREE_PRESERVE_KEYS) or (new_key in SUBTREE_PRESERVE_KEYS)
            if is_map_container:
                # Inside a map container (e.g. folders/domains/headers), keys are user/header IDs;
                # their values are entry dicts whose inner fields still translate normally,
                # even if a folder is literally named "folders" or "domains".
                child_is_map_container = False
                child_parent_key = None
            else:
                child_is_map_container = isinstance(k, str) and (
                    k in _MAP_CONTAINER_KEYS or new_key in _MAP_CONTAINER_KEYS
                )
                child_parent_key = None if (isinstance(k, str) and "://" in k) else (new_key if isinstance(new_key, str) else None)

            new_dict[new_key] = _translate_keys(
                v,
                parent_key=child_parent_key,
                preserve_subtree=next_preserve_subtree,
                is_map_container=child_is_map_container,
            )
        return new_dict
    elif isinstance(data, list):
        return [
            _translate_keys(
                i,
                parent_key=None,
                preserve_subtree=preserve_subtree,
                is_map_container=False,
            )
            for i in data
        ]
    return data

def success(result: Any = None, preserve_data_keys: bool = False, **kwargs) -> Dict[str, Any]:
    """Standard success response."""
    response = {"success": True}
    if result is not None:
        if isinstance(result, dict):
            response.update(result)
        else:
            response["result"] = result
    response.update(kwargs)
    if preserve_data_keys and "data" in response:
        raw_data = response.pop("data")
        translated = _translate_keys(response)
        translated["data"] = PreservedPayload(raw_data)
        return TranslatedEnvelope(translated)
    return TranslatedEnvelope(_translate_keys(response))

def failure(error: str, **kwargs) -> Dict[str, Any]:
    """Standard failure response."""
    response = {"success": False, "error": error}
    response.update(kwargs)
    return TranslatedEnvelope(_translate_keys(response))
