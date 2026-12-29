"""A small JSON-Schema validator for tool arguments.

This is deliberately a subset, not a new dependency. It covers the keywords
the built-in schemas use. Unknown keywords are ignored so MCP schemas are not
rejected for having constraints we do not understand.
"""

from __future__ import annotations

from typing import Any

_JSON_TYPES = {"object", "array", "string", "integer", "number", "boolean", "null"}


def _type_ok(value: Any, expected: str) -> bool:
    if expected == "object":
        return isinstance(value, dict)
    if expected == "array":
        return isinstance(value, list)
    if expected == "string":
        return isinstance(value, str)
    if expected == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if expected == "number":
        return isinstance(value, int | float) and not isinstance(value, bool)
    if expected == "boolean":
        return isinstance(value, bool)
    if expected == "null":
        return value is None
    return True


def _check(value: Any, schema: Any, path: str, errors: list[str]) -> None:
    if not isinstance(schema, dict):
        return
    expected = schema.get("type")
    if isinstance(expected, str):
        expected = [expected]
    if isinstance(expected, list):
        allowed = [t for t in expected if isinstance(t, str) and t in _JSON_TYPES]
        if allowed and not any(_type_ok(value, t) for t in allowed):
            errors.append(f"{path}: expected {' or '.join(allowed)}")
            return
    if "enum" in schema and value not in (schema.get("enum") or []):
        errors.append(f"{path}: must be one of {schema.get('enum')}")
        return
    if isinstance(value, str):
        if isinstance(schema.get("minLength"), int) and len(value) < schema["minLength"]:
            errors.append(f"{path}: shorter than {schema['minLength']} characters")
        if isinstance(schema.get("maxLength"), int) and len(value) > schema["maxLength"]:
            errors.append(f"{path}: longer than {schema['maxLength']} characters")
    if isinstance(value, int | float) and not isinstance(value, bool):
        lo, hi = schema.get("minimum"), schema.get("maximum")
        if isinstance(lo, int | float) and value < lo:
            errors.append(f"{path}: must be >= {lo}")
        if isinstance(hi, int | float) and value > hi:
            errors.append(f"{path}: must be <= {hi}")
    if isinstance(value, list) and isinstance(schema.get("items"), dict):
        for i, item in enumerate(value):
            _check(item, schema["items"], f"{path}[{i}]", errors)
    if isinstance(value, dict):
        props = schema.get("properties") if isinstance(schema.get("properties"), dict) else {}
        for key in schema.get("required") or []:
            if isinstance(key, str) and key not in value:
                label = key if not path or path == "arguments" else f"{path}.{key}"
                errors.append(f"{label}: required")
        additional = schema.get("additionalProperties", True)
        for key, item in value.items():
            label = f"{path}.{key}" if path else str(key)
            if key in props:
                _check(item, props[key], label, errors)
            elif additional is False:
                errors.append(f"{label}: unexpected argument")
            elif isinstance(additional, dict):
                _check(item, additional, label, errors)


def validate_arguments(schema: dict[str, Any] | None, args: Any) -> str | None:
    """Return a short error string, or None when the arguments are valid."""
    if not isinstance(schema, dict):
        return None
    errors: list[str] = []
    _check(args, schema, "", errors)
    return "; ".join(errors[:5]) or None
