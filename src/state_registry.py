from __future__ import annotations

from typing import Any

# Canonical catalog of all 50 US states + District of Columbia.
# States in NO_INCOME_TAX_STATES compute $0 state individual income tax.
# Built-in progressive engines exist for CA and NY; all other states support
# configurable flat rates or custom progressive tax brackets.
STATE_CATALOG: dict[str, dict[str, Any]] = {
    "AL": {"code": "AL", "name": "Alabama", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.05, "default_std_deduction_single": 3000.0, "default_std_deduction_mfj": 8500.0},
    "AK": {"code": "AK", "name": "Alaska", "has_income_tax": False, "engine": "no_income_tax", "default_flat_rate": 0.0, "default_std_deduction_single": 0.0, "default_std_deduction_mfj": 0.0},
    "AZ": {"code": "AZ", "name": "Arizona", "has_income_tax": True, "engine": "flat", "default_flat_rate": 0.025, "default_std_deduction_single": 15750.0, "default_std_deduction_mfj": 31500.0},
    "AR": {"code": "AR", "name": "Arkansas", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.039, "default_std_deduction_single": 2470.0, "default_std_deduction_mfj": 4940.0},
    "CA": {"code": "CA", "name": "California", "has_income_tax": True, "engine": "built_in", "default_flat_rate": 0.093, "default_std_deduction_single": 5706.0, "default_std_deduction_mfj": 11412.0, "supports_sdi": True},
    "CO": {"code": "CO", "name": "Colorado", "has_income_tax": True, "engine": "flat", "default_flat_rate": 0.044, "default_std_deduction_single": 15750.0, "default_std_deduction_mfj": 31500.0},
    "CT": {"code": "CT", "name": "Connecticut", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.05, "default_std_deduction_single": 0.0, "default_std_deduction_mfj": 0.0},
    "DE": {"code": "DE", "name": "Delaware", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.055, "default_std_deduction_single": 3250.0, "default_std_deduction_mfj": 6500.0},
    "DC": {"code": "DC", "name": "District of Columbia", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.065, "default_std_deduction_single": 15750.0, "default_std_deduction_mfj": 31500.0},
    "FL": {"code": "FL", "name": "Florida", "has_income_tax": False, "engine": "no_income_tax", "default_flat_rate": 0.0, "default_std_deduction_single": 0.0, "default_std_deduction_mfj": 0.0},
    "GA": {"code": "GA", "name": "Georgia", "has_income_tax": True, "engine": "flat", "default_flat_rate": 0.0519, "default_std_deduction_single": 12000.0, "default_std_deduction_mfj": 24000.0},
    "HI": {"code": "HI", "name": "Hawaii", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.072, "default_std_deduction_single": 4400.0, "default_std_deduction_mfj": 8800.0},
    "ID": {"code": "ID", "name": "Idaho", "has_income_tax": True, "engine": "flat", "default_flat_rate": 0.05695, "default_std_deduction_single": 15750.0, "default_std_deduction_mfj": 31500.0},
    "IL": {"code": "IL", "name": "Illinois", "has_income_tax": True, "engine": "flat", "default_flat_rate": 0.0495, "default_std_deduction_single": 2850.0, "default_std_deduction_mfj": 5700.0},
    "IN": {"code": "IN", "name": "Indiana", "has_income_tax": True, "engine": "flat", "default_flat_rate": 0.03, "default_std_deduction_single": 1000.0, "default_std_deduction_mfj": 2000.0},
    "IA": {"code": "IA", "name": "Iowa", "has_income_tax": True, "engine": "flat", "default_flat_rate": 0.038, "default_std_deduction_single": 15750.0, "default_std_deduction_mfj": 31500.0},
    "KS": {"code": "KS", "name": "Kansas", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.052, "default_std_deduction_single": 3605.0, "default_std_deduction_mfj": 8240.0},
    "KY": {"code": "KY", "name": "Kentucky", "has_income_tax": True, "engine": "flat", "default_flat_rate": 0.04, "default_std_deduction_single": 3270.0, "default_std_deduction_mfj": 6540.0},
    "LA": {"code": "LA", "name": "Louisiana", "has_income_tax": True, "engine": "flat", "default_flat_rate": 0.03, "default_std_deduction_single": 12500.0, "default_std_deduction_mfj": 25000.0},
    "ME": {"code": "ME", "name": "Maine", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.058, "default_std_deduction_single": 15000.0, "default_std_deduction_mfj": 30000.0},
    "MD": {"code": "MD", "name": "Maryland", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.05, "default_std_deduction_single": 2700.0, "default_std_deduction_mfj": 5450.0},
    "MA": {"code": "MA", "name": "Massachusetts", "has_income_tax": True, "engine": "flat", "default_flat_rate": 0.05, "default_std_deduction_single": 4400.0, "default_std_deduction_mfj": 8800.0},
    "MI": {"code": "MI", "name": "Michigan", "has_income_tax": True, "engine": "flat", "default_flat_rate": 0.0425, "default_std_deduction_single": 5800.0, "default_std_deduction_mfj": 11600.0},
    "MN": {"code": "MN", "name": "Minnesota", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.068, "default_std_deduction_single": 14950.0, "default_std_deduction_mfj": 29900.0},
    "MS": {"code": "MS", "name": "Mississippi", "has_income_tax": True, "engine": "flat", "default_flat_rate": 0.044, "default_std_deduction_single": 2300.0, "default_std_deduction_mfj": 4600.0},
    "MO": {"code": "MO", "name": "Missouri", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.047, "default_std_deduction_single": 15750.0, "default_std_deduction_mfj": 31500.0},
    "MT": {"code": "MT", "name": "Montana", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.052, "default_std_deduction_single": 15750.0, "default_std_deduction_mfj": 31500.0},
    "NE": {"code": "NE", "name": "Nebraska", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.052, "default_std_deduction_single": 8600.0, "default_std_deduction_mfj": 17200.0},
    "NV": {"code": "NV", "name": "Nevada", "has_income_tax": False, "engine": "no_income_tax", "default_flat_rate": 0.0, "default_std_deduction_single": 0.0, "default_std_deduction_mfj": 0.0},
    "NH": {"code": "NH", "name": "New Hampshire", "has_income_tax": False, "engine": "no_income_tax", "default_flat_rate": 0.0, "default_std_deduction_single": 0.0, "default_std_deduction_mfj": 0.0},
    "NJ": {"code": "NJ", "name": "New Jersey", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.055, "default_std_deduction_single": 1000.0, "default_std_deduction_mfj": 2000.0},
    "NM": {"code": "NM", "name": "New Mexico", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.049, "default_std_deduction_single": 15750.0, "default_std_deduction_mfj": 31500.0},
    "NY": {"code": "NY", "name": "New York", "has_income_tax": True, "engine": "built_in", "default_flat_rate": 0.06, "default_std_deduction_single": 8000.0, "default_std_deduction_mfj": 16050.0},
    "NC": {"code": "NC", "name": "North Carolina", "has_income_tax": True, "engine": "flat", "default_flat_rate": 0.0425, "default_std_deduction_single": 12750.0, "default_std_deduction_mfj": 25500.0},
    "ND": {"code": "ND", "name": "North Dakota", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.02, "default_std_deduction_single": 15750.0, "default_std_deduction_mfj": 31500.0},
    "OH": {"code": "OH", "name": "Ohio", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.035, "default_std_deduction_single": 0.0, "default_std_deduction_mfj": 0.0},
    "OK": {"code": "OK", "name": "Oklahoma", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.0475, "default_std_deduction_single": 6350.0, "default_std_deduction_mfj": 12700.0},
    "OR": {"code": "OR", "name": "Oregon", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.0875, "default_std_deduction_single": 2835.0, "default_std_deduction_mfj": 5670.0},
    "PA": {"code": "PA", "name": "Pennsylvania", "has_income_tax": True, "engine": "flat", "default_flat_rate": 0.0307, "default_std_deduction_single": 0.0, "default_std_deduction_mfj": 0.0},
    "RI": {"code": "RI", "name": "Rhode Island", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.0475, "default_std_deduction_single": 10900.0, "default_std_deduction_mfj": 21800.0},
    "SC": {"code": "SC", "name": "South Carolina", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.06, "default_std_deduction_single": 15750.0, "default_std_deduction_mfj": 31500.0},
    "SD": {"code": "SD", "name": "South Dakota", "has_income_tax": False, "engine": "no_income_tax", "default_flat_rate": 0.0, "default_std_deduction_single": 0.0, "default_std_deduction_mfj": 0.0},
    "TN": {"code": "TN", "name": "Tennessee", "has_income_tax": False, "engine": "no_income_tax", "default_flat_rate": 0.0, "default_std_deduction_single": 0.0, "default_std_deduction_mfj": 0.0},
    "TX": {"code": "TX", "name": "Texas", "has_income_tax": False, "engine": "no_income_tax", "default_flat_rate": 0.0, "default_std_deduction_single": 0.0, "default_std_deduction_mfj": 0.0},
    "UT": {"code": "UT", "name": "Utah", "has_income_tax": True, "engine": "flat", "default_flat_rate": 0.0455, "default_std_deduction_single": 0.0, "default_std_deduction_mfj": 0.0},
    "VT": {"code": "VT", "name": "Vermont", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.066, "default_std_deduction_single": 7500.0, "default_std_deduction_mfj": 15000.0},
    "VA": {"code": "VA", "name": "Virginia", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.0575, "default_std_deduction_single": 8500.0, "default_std_deduction_mfj": 17000.0},
    "WA": {"code": "WA", "name": "Washington", "has_income_tax": False, "engine": "no_income_tax", "default_flat_rate": 0.0, "default_std_deduction_single": 0.0, "default_std_deduction_mfj": 0.0},
    "WV": {"code": "WV", "name": "West Virginia", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.0482, "default_std_deduction_single": 2000.0, "default_std_deduction_mfj": 4000.0},
    "WI": {"code": "WI", "name": "Wisconsin", "has_income_tax": True, "engine": "custom", "default_flat_rate": 0.053, "default_std_deduction_single": 13560.0, "default_std_deduction_mfj": 25110.0},
    "WY": {"code": "WY", "name": "Wyoming", "has_income_tax": False, "engine": "no_income_tax", "default_flat_rate": 0.0, "default_std_deduction_single": 0.0, "default_std_deduction_mfj": 0.0},
}

ALL_STATE_CODES: tuple[str, ...] = tuple(sorted(STATE_CATALOG.keys()))
NO_INCOME_TAX_STATES: frozenset[str] = frozenset(
    code for code, info in STATE_CATALOG.items() if not info["has_income_tax"]
)
BUILT_IN_STATE_ENGINES: frozenset[str] = frozenset({"CA", "NY"})
VALID_FILING_STATUSES: frozenset[str] = frozenset({"mfj", "single", "mfs", "hoh"})

_NAME_TO_CODE: dict[str, str] = {
    info["name"].lower(): code for code, info in STATE_CATALOG.items()
}
_NAME_TO_CODE.update(
    {
        "new_york": "NY",
        "california": "CA",
        "district_of_columbia": "DC",
        "d.c.": "DC",
        "washington dc": "DC",
    }
)

HOUSEHOLD_SETTINGS_KEY = "household_settings"

DEFAULT_HOUSEHOLD_SETTINGS: dict[str, Any] = {
    "owners": {
        "user": {"display_name": "Primary", "keywords": []},
        "spouse": {"display_name": "Spouse", "keywords": []},
        "joint": {"display_name": "Joint", "keywords": ["joint"]},
    },
    "filing_status": "mfj",
    "state_settings": {
        "mode": "auto",
        "resident_state": None,
        "non_resident_states": [],
        "custom_state_configs": {},
    },
    "nextcloud_tax_root": "/Taxes",
}


def normalize_state_code(value: Any) -> str | None:
    """Normalize a state code or state name to its 2-letter uppercase code, or None."""
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    upper = cleaned.upper()
    if upper in ("FED", "FEDERAL", "US", "USA", "ALL"):
        return None
    if upper in STATE_CATALOG:
        return upper
    return _NAME_TO_CODE.get(cleaned.lower())


def jurisdiction_to_state_code(jurisdiction: str | None) -> str | None:
    """Map legacy ('california', 'new_york') or 2-letter jurisdiction to state code."""
    return normalize_state_code(jurisdiction)


def legacy_key_for_state(state_code: str) -> str:
    """Return legacy jurisdiction slug for CA/NY or uppercase 2-letter code."""
    code = normalize_state_code(state_code) or state_code.upper()
    if code == "CA":
        return "california"
    if code == "NY":
        return "new_york"
    return code


def state_name(state_code: str) -> str:
    code = normalize_state_code(state_code) or state_code.upper()
    info = STATE_CATALOG.get(code)
    return str(info["name"]) if info else code


def is_no_tax_state(state_code: str) -> bool:
    code = normalize_state_code(state_code) or state_code.upper()
    return code in NO_INCOME_TAX_STATES


def get_owner_display_map(settings: dict[str, Any] | None = None) -> dict[str, str]:
    """Return {'user': ..., 'spouse': ..., 'joint': ...} display names."""
    norm = normalize_household_settings(settings)
    owners = norm["owners"]
    return {
        "user": str(owners["user"]["display_name"]),
        "spouse": str(owners["spouse"]["display_name"]),
        "joint": str(owners["joint"]["display_name"]),
    }


def _clean_text(value: Any, *, max_len: int = 64) -> str:
    if not isinstance(value, str):
        return ""
    cleaned = "".join(ch for ch in value if ord(ch) >= 32 and ch != "\x7f").strip()
    return cleaned[:max_len]


def validate_custom_state_config(raw: Any, state_code: str) -> dict[str, Any]:
    """Validate and normalize a custom flat-rate or progressive bracket configuration."""
    if not isinstance(raw, dict):
        raise ValueError(f"Custom config for {state_code} must be an object")

    rate_mode = str(raw.get("rate_mode") or "default").strip().lower()
    if rate_mode not in {"default", "flat", "brackets"}:
        raise ValueError(f"Invalid rate_mode for {state_code}")

    out: dict[str, Any] = {"rate_mode": rate_mode}

    if "standard_deduction" in raw and raw["standard_deduction"] is not None and raw["standard_deduction"] != "":
        try:
            ded = float(raw["standard_deduction"])
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Invalid standard_deduction for {state_code}") from exc
        if ded < 0 or ded > 500_000:
            raise ValueError(f"standard_deduction out of range for {state_code}")
        out["standard_deduction"] = round(ded, 2)

    if rate_mode == "flat":
        try:
            flat_rate = float(raw.get("flat_rate", 0.0))
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Invalid flat_rate for {state_code}") from exc
        if flat_rate < 0.0 or flat_rate > 0.25:
            raise ValueError(f"flat_rate for {state_code} must be between 0 and 0.25")
        out["flat_rate"] = round(flat_rate, 6)

    if rate_mode == "brackets":
        raw_brackets = raw.get("brackets")
        if not isinstance(raw_brackets, list) or not raw_brackets:
            raise ValueError(f"brackets must be a non-empty array for {state_code}")
        if len(raw_brackets) > 20:
            raise ValueError(f"Too many brackets for {state_code}")
        normalized_brackets: list[dict[str, float | None]] = []
        prev_up_to = -1.0
        for idx, item in enumerate(raw_brackets):
            if not isinstance(item, dict):
                raise ValueError(f"Bracket entry for {state_code} must be an object")
            try:
                rate = float(item.get("rate", 0.0))
            except (TypeError, ValueError) as exc:
                raise ValueError(f"Invalid bracket rate for {state_code}") from exc
            if rate < 0.0 or rate > 0.25:
                raise ValueError(f"Bracket rate for {state_code} must be between 0 and 0.25")
            raw_up_to = item.get("up_to")
            if raw_up_to is None or raw_up_to == "":
                up_to: float | None = None
                if idx != len(raw_brackets) - 1:
                    raise ValueError(f"Only the final bracket for {state_code} may have up_to = null")
            else:
                try:
                    up_to = float(raw_up_to)
                except (TypeError, ValueError) as exc:
                    raise ValueError(f"Invalid bracket upper bound for {state_code}") from exc
                if up_to <= 0 or up_to <= prev_up_to:
                    raise ValueError(f"Bracket thresholds for {state_code} must be strictly increasing")
                prev_up_to = up_to
            normalized_brackets.append({"up_to": up_to, "rate": round(rate, 6)})
        out["brackets"] = normalized_brackets

    if "sdi_rate" in raw and raw["sdi_rate"] is not None and raw["sdi_rate"] != "":
        try:
            sdi_rate = float(raw["sdi_rate"])
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Invalid sdi_rate for {state_code}") from exc
        if sdi_rate < 0.0 or sdi_rate > 0.05:
            raise ValueError(f"sdi_rate for {state_code} must be between 0 and 0.05")
        out["sdi_rate"] = round(sdi_rate, 6)

    if "sdi_wage_cap" in raw and raw["sdi_wage_cap"] is not None and raw["sdi_wage_cap"] != "":
        try:
            cap = float(raw["sdi_wage_cap"])
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Invalid sdi_wage_cap for {state_code}") from exc
        if cap < 0 or cap > 10_000_000:
            raise ValueError(f"sdi_wage_cap out of range for {state_code}")
        out["sdi_wage_cap"] = round(cap, 2)

    return out


def validate_household_settings_payload(payload: Any) -> dict[str, Any]:
    """Strictly validate household and state configuration submitted via API."""
    if not isinstance(payload, dict):
        raise ValueError("Settings payload must be a JSON object")

    defaults = DEFAULT_HOUSEHOLD_SETTINGS

    raw_owners = payload.get("owners")
    if raw_owners is None:
        raw_owners = defaults["owners"]
    if not isinstance(raw_owners, dict):
        raise ValueError("owners must be an object")

    owners_out: dict[str, dict[str, Any]] = {}
    default_names = {"user": "Primary", "spouse": "Spouse", "joint": "Joint"}
    for key in ("user", "spouse", "joint"):
        entry = raw_owners.get(key)
        if entry is None:
            entry = defaults["owners"][key]
        if not isinstance(entry, dict):
            raise ValueError(f"owners.{key} must be an object")
        display_name = _clean_text(entry.get("display_name") or default_names[key], max_len=48)
        if not display_name:
            display_name = default_names[key]
        raw_kw = entry.get("keywords")
        keywords: list[str] = []
        if raw_kw is not None:
            if not isinstance(raw_kw, list):
                raise ValueError(f"owners.{key}.keywords must be an array")
            seen_kw: set[str] = set()
            for kw in raw_kw[:20]:
                clean_kw = _clean_text(kw, max_len=64).lower()
                if clean_kw and clean_kw not in seen_kw:
                    seen_kw.add(clean_kw)
                    keywords.append(clean_kw)
        owners_out[key] = {"display_name": display_name, "keywords": keywords}

    filing_status = str(payload.get("filing_status") or defaults["filing_status"]).strip().lower()
    if filing_status not in VALID_FILING_STATUSES:
        raise ValueError(f"Invalid filing_status: {filing_status!r}")

    raw_state = payload.get("state_settings")
    if raw_state is None:
        raw_state = defaults["state_settings"]
    if not isinstance(raw_state, dict):
        raise ValueError("state_settings must be an object")

    mode = str(raw_state.get("mode") or "auto").strip().lower()
    if mode not in {"auto", "custom"}:
        raise ValueError("state_settings.mode must be 'auto' or 'custom'")

    raw_res = raw_state.get("resident_state")
    if raw_res in (None, ""):
        resident_state: str | None = None
    else:
        resident_state = normalize_state_code(raw_res)
        if resident_state is None:
            raise ValueError(f"Unknown resident_state: {raw_res!r}")

    raw_non_res = raw_state.get("non_resident_states")
    non_resident_states: list[str] = []
    if raw_non_res is not None:
        if not isinstance(raw_non_res, list):
            raise ValueError("state_settings.non_resident_states must be an array")
        seen_nr: set[str] = set()
        for entry in raw_non_res:
            code = normalize_state_code(entry)
            if code is None:
                raise ValueError(f"Unknown state code in non_resident_states: {entry!r}")
            if code != resident_state and code not in seen_nr:
                seen_nr.add(code)
                non_resident_states.append(code)

    raw_custom = raw_state.get("custom_state_configs")
    custom_state_configs: dict[str, dict[str, Any]] = {}
    if raw_custom is not None:
        if not isinstance(raw_custom, dict):
            raise ValueError("state_settings.custom_state_configs must be an object")
        for raw_code, cfg in raw_custom.items():
            code = normalize_state_code(raw_code)
            if code is None:
                raise ValueError(f"Unknown state code in custom_state_configs: {raw_code!r}")
            custom_state_configs[code] = validate_custom_state_config(cfg, code)

    nextcloud_tax_root = _clean_text(payload.get("nextcloud_tax_root") or "/Taxes", max_len=120) or "/Taxes"
    if not nextcloud_tax_root.startswith("/"):
        nextcloud_tax_root = f"/{nextcloud_tax_root}"

    return {
        "owners": owners_out,
        "filing_status": filing_status,
        "state_settings": {
            "mode": mode,
            "resident_state": resident_state,
            "non_resident_states": non_resident_states,
            "custom_state_configs": custom_state_configs,
        },
        "nextcloud_tax_root": nextcloud_tax_root,
    }


def normalize_household_settings(raw: dict[str, Any] | None) -> dict[str, Any]:
    """Normalize persisted or partial household settings with safe fallbacks."""
    if not isinstance(raw, dict):
        return validate_household_settings_payload(DEFAULT_HOUSEHOLD_SETTINGS)
    try:
        return validate_household_settings_payload(raw)
    except ValueError:
        return validate_household_settings_payload(DEFAULT_HOUSEHOLD_SETTINGS)


def resolve_active_states(
    *,
    detected_states: list[str] | tuple[str, ...] | set[str],
    state_settings: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Determine which US states should be evaluated and shown in UI/tables."""
    norm_settings = normalize_household_settings(
        {"state_settings": state_settings} if isinstance(state_settings, dict) else None
    )["state_settings"]

    mode = norm_settings["mode"]
    resident_state = norm_settings["resident_state"]
    configured_non_res = [
        c for c in norm_settings["non_resident_states"] if c != resident_state
    ]
    detected_sorted = sorted(
        {code for entry in detected_states if (code := normalize_state_code(entry)) is not None}
    )

    active: list[str] = []
    if resident_state:
        active.append(resident_state)

    if mode == "auto":
        for code in detected_sorted:
            if code not in active:
                active.append(code)
        for code in configured_non_res:
            if code not in active:
                active.append(code)
    else:
        for code in configured_non_res:
            if code not in active:
                active.append(code)

    roles: dict[str, str] = {}
    for code in active:
        roles[code] = "resident" if code == resident_state else "non_resident"

    # If user didn't pick a resident_state yet and only 1 auto-detected state exists,
    # treat that single state as effective resident unless another was selected.
    effective_resident = resident_state
    if effective_resident is None and len(active) == 1:
        effective_resident = active[0]
        roles[effective_resident] = "resident"

    return {
        "mode": mode,
        "resident_state": resident_state,
        "effective_resident_state": effective_resident,
        "non_resident_states": configured_non_res,
        "detected_states": detected_sorted,
        "active_states": active,
        "roles": roles,
    }


def compute_generic_state_tax(
    state_agi: float,
    filing_status: str,
    state_code: str,
    custom_config: dict[str, Any] | None = None,
    *,
    sdi_wages: float = 0.0,
) -> dict[str, Any]:
    """Compute tax for no-income-tax states, flat-tax states, or custom bracket states."""
    code = normalize_state_code(state_code) or state_code.upper()
    info = STATE_CATALOG.get(
        code,
        {
            "code": code,
            "name": code,
            "has_income_tax": True,
            "engine": "custom",
            "default_flat_rate": 0.05,
            "default_std_deduction_single": 0.0,
            "default_std_deduction_mfj": 0.0,
        },
    )
    agi = max(0.0, float(state_agi))

    if not info["has_income_tax"]:
        return {
            "state_code": code,
            "state_name": info["name"],
            "has_income_tax": False,
            "engine_type": "no_income_tax",
            "needs_configuration": False,
            "agi": round(agi, 2),
            "standard_deduction": 0.0,
            "taxable_income": 0.0,
            "income_tax": 0.0,
            "sdi_tax": 0.0,
            "total_tax": 0.0,
            "effective_rate": 0.0,
            "marginal_rate": 0.0,
            "notes": f"{info['name']} levies no state individual income tax.",
        }

    cfg = custom_config if isinstance(custom_config, dict) else {}
    is_mfj = filing_status == "mfj"
    default_ded = float(
        info["default_std_deduction_mfj"] if is_mfj else info["default_std_deduction_single"]
    )
    std_ded = float(cfg["standard_deduction"]) if "standard_deduction" in cfg else default_ded
    taxable = max(0.0, agi - std_ded)
    rate_mode = str(cfg.get("rate_mode") or "default").lower()

    marginal_rate = 0.0
    income_tax = 0.0
    needs_configuration = False

    if rate_mode == "brackets" and isinstance(cfg.get("brackets"), list) and cfg["brackets"]:
        prev = 0.0
        for b in cfg["brackets"]:
            rate = float(b.get("rate", 0.0))
            upper = b.get("up_to")
            if taxable <= prev:
                break
            if upper is None:
                income_tax += (taxable - prev) * rate
                marginal_rate = rate
                break
            upper_val = float(upper)
            span = min(taxable, upper_val) - prev
            if span > 0:
                income_tax += span * rate
                marginal_rate = rate
            prev = upper_val
        engine_type = "custom_brackets"
        notes = f"{info['name']} custom progressive brackets"
    else:
        if rate_mode == "flat":
            flat_rate = float(cfg.get("flat_rate", 0.0))
            engine_type = "custom_flat"
            notes = f"{info['name']} custom flat rate ({flat_rate * 100:.2f}%)"
        else:
            flat_rate = float(info.get("default_flat_rate", 0.05))
            if info.get("engine") == "flat":
                engine_type = "flat_rate"
                notes = f"{info['name']} default flat rate ({flat_rate * 100:.2f}%)"
            else:
                engine_type = "generic_estimate"
                needs_configuration = True
                notes = (
                    f"{info['name']} uses a {flat_rate * 100:.2f}% placeholder rate — "
                    "configure flat rate or custom brackets in Settings"
                )
        income_tax = taxable * flat_rate
        marginal_rate = flat_rate if taxable > 0 else 0.0

    sdi_rate = float(cfg.get("sdi_rate") or 0.0)
    sdi_cap = cfg.get("sdi_wage_cap")
    sdi_base = max(0.0, float(sdi_wages or agi))
    if sdi_cap is not None:
        sdi_base = min(sdi_base, float(sdi_cap))
    sdi_tax = round(sdi_base * sdi_rate, 2) if sdi_rate > 0 else 0.0

    income_tax_r = round(income_tax, 2)
    total_tax_r = round(income_tax_r + sdi_tax, 2)
    eff_rate = round(total_tax_r / agi, 4) if agi > 0 else 0.0

    return {
        "state_code": code,
        "state_name": info["name"],
        "has_income_tax": True,
        "engine_type": engine_type,
        "needs_configuration": needs_configuration,
        "agi": round(agi, 2),
        "standard_deduction": round(std_ded, 2),
        "taxable_income": round(taxable, 2),
        "income_tax": income_tax_r,
        "sdi_tax": sdi_tax,
        "total_tax": total_tax_r,
        "effective_rate": eff_rate,
        "marginal_rate": round(marginal_rate, 6),
        "notes": notes,
    }
