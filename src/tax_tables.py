from __future__ import annotations

import copy
from decimal import Decimal, InvalidOperation
from typing import Any

_CENTS_FIELDS = (
    "fed_std_deduction_cents",
    "fed_niit_threshold_cents",
    "fed_addl_medicare_threshold_cents",
    "oasdi_wage_base_cents",
    "ca_std_deduction_cents",
    "ca_mental_health_threshold_cents",
    "ca_personal_exemption_credit_cents",
    "ca_exemption_phaseout_agi_cents",
    "ca_exemption_reduction_per_step_cents",
    "ca_exemption_step_cents",
    "ca_high_income_safe_harbor_agi_cents",
    "ny_std_deduction_cents",
    "ny_recapture_agi_threshold_cents",
)

_POSITIVE_CENTS_FIELDS = frozenset({"ca_exemption_step_cents"})

_RATE_FIELDS = (
    "fed_niit_rate",
    "fed_addl_medicare_rate",
    "oasdi_rate",
    "medicare_rate",
    "ca_mental_health_rate",
    "ca_sdi_rate",
)

_BRACKET_FIELDS = (
    "fed_ordinary_brackets",
    "fed_ltcg_brackets",
    "ca_brackets",
    "ny_brackets",
)

_WEIGHT_FIELDS = (
    "fed_quarterly_weights",
    "ca_quarterly_weights",
    "ny_quarterly_weights",
)

_SHARED_BASE: dict[str, Any] = {
    "filing_status": "mfj",
    "fed_niit_threshold_cents": 25000000,
    "fed_niit_rate": "0.038",
    "fed_addl_medicare_threshold_cents": 25000000,
    "fed_addl_medicare_rate": "0.009",
    "oasdi_rate": "0.062",
    "medicare_rate": "0.0145",
    "fed_quarterly_weights": ["0.25", "0.25", "0.25", "0.25"],
    "ca_mental_health_threshold_cents": 100000000,
    "ca_mental_health_rate": "0.01",
    "ca_exemption_reduction_per_step_cents": 1200,
    "ca_exemption_step_cents": 250000,
    "ca_high_income_safe_harbor_agi_cents": 100000000,
    "ca_quarterly_weights": ["0.30", "0.40", "0.00", "0.30"],
    "ny_recapture_agi_threshold_cents": 10765000,
    "ny_quarterly_weights": ["0.25", "0.25", "0.25", "0.25"],
    "derived_from_year": None,
    "uncertain_fields": [],
}

_OFFICIAL_YEAR_CONFIGS: dict[int, dict[str, Any]] = {
    2025: {
        **_SHARED_BASE,
        "tax_year": 2025,
        "fed_std_deduction_cents": 3150000,
        "fed_ordinary_brackets": [
            (2385000, "0.10"),
            (9695000, "0.12"),
            (20670000, "0.22"),
            (39460000, "0.24"),
            (50105000, "0.32"),
            (75160000, "0.35"),
            (None, "0.37"),
        ],
        "fed_ltcg_brackets": [
            (9670000, "0.00"),
            (60005000, "0.15"),
            (None, "0.20"),
        ],
        "oasdi_wage_base_cents": 17610000,
        "ca_std_deduction_cents": 1141200,
        "ca_brackets": [
            (2215800, "0.01"),
            (5252800, "0.02"),
            (8290400, "0.04"),
            (11508400, "0.06"),
            (14544800, "0.08"),
            (74295800, "0.093"),
            (89154200, "0.103"),
            (148590600, "0.113"),
            (None, "0.123"),
        ],
        "ca_personal_exemption_credit_cents": 30600,
        "ca_exemption_phaseout_agi_cents": 50441100,
        "ca_sdi_rate": "0.012",
        "ny_std_deduction_cents": 1605000,
        "ny_brackets": [
            (1715000, "0.040"),
            (2360000, "0.045"),
            (2790000, "0.0525"),
            (16155000, "0.055"),
            (32320000, "0.060"),
            (215535000, "0.0685"),
            (500000000, "0.0965"),
            (2500000000, "0.103"),
            (None, "0.109"),
        ],
    },
    2026: {
        **_SHARED_BASE,
        "tax_year": 2026,
        "fed_std_deduction_cents": 3220000,
        "fed_ordinary_brackets": [
            (2480000, "0.10"),
            (10080000, "0.12"),
            (21140000, "0.22"),
            (40355000, "0.24"),
            (51245000, "0.32"),
            (76870000, "0.35"),
            (None, "0.37"),
        ],
        "fed_ltcg_brackets": [
            (9890000, "0.00"),
            (61370000, "0.15"),
            (None, "0.20"),
        ],
        "oasdi_wage_base_cents": 18450000,
        "ca_std_deduction_cents": 1180000,
        "ca_brackets": [
            (2291200, "0.01"),
            (5431400, "0.02"),
            (8572200, "0.04"),
            (11899600, "0.06"),
            (15039400, "0.08"),
            (76821800, "0.093"),
            (92185400, "0.103"),
            (153642600, "0.113"),
            (None, "0.123"),
        ],
        "ca_personal_exemption_credit_cents": 31600,
        "ca_exemption_phaseout_agi_cents": 52156100,
        "uncertain_fields": ["ca_exemption_phaseout_agi_cents"],
        "ca_sdi_rate": "0.013",
        "ny_std_deduction_cents": 1605000,
        "ny_brackets": [
            (1715000, "0.039"),
            (2360000, "0.044"),
            (2790000, "0.0515"),
            (16155000, "0.054"),
            (32320000, "0.059"),
            (215535000, "0.0685"),
            (500000000, "0.0965"),
            (2500000000, "0.103"),
            (None, "0.109"),
        ],
    },
}


def get_default_tax_config(tax_year: int) -> dict[str, Any]:
    """Return a deep copy of the official MFJ tax config for 2025, 2026, or derived 2027+."""
    if not isinstance(tax_year, int) or isinstance(tax_year, bool):
        raise ValueError(f"tax_year must be an integer, got {tax_year!r}")
    if tax_year < 2025:
        raise ValueError(f"Unsupported tax year {tax_year}: only 2025+ is supported")
    if tax_year in _OFFICIAL_YEAR_CONFIGS:
        return copy.deepcopy(_OFFICIAL_YEAR_CONFIGS[tax_year])

    derived = copy.deepcopy(_OFFICIAL_YEAR_CONFIGS[2026])
    derived["tax_year"] = tax_year
    derived["derived_from_year"] = 2026
    derived["derived_note"] = (
        f"Tax year {tax_year} tables are derived from 2026 official MFJ tables; "
        "review and override once IRS, CA FTB, and NY DTF publish official inflation adjustments."
    )
    return derived


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _parse_rate(value: Any, field_name: str) -> Decimal:
    if isinstance(value, bool):
        raise ValueError(f"{field_name} must be a numeric rate, got bool")
    try:
        dec = Decimal(str(value))
    except (InvalidOperation, ValueError, TypeError) as exc:
        raise ValueError(f"{field_name} is not a valid decimal rate: {value!r}") from exc
    if not dec.is_finite() or dec < Decimal("0") or dec > Decimal("1"):
        raise ValueError(f"{field_name} must be in [0, 1], got {dec}")
    return dec


def _validate_brackets(brackets: Any, field_name: str) -> None:
    if not isinstance(brackets, (list, tuple)) or not brackets:
        raise ValueError(f"{field_name} must be a non-empty list of (limit, rate) pairs")
    prev_limit = 0
    last_idx = len(brackets) - 1
    for idx, entry in enumerate(brackets):
        if not isinstance(entry, (list, tuple)) or len(entry) != 2:
            raise ValueError(f"{field_name}[{idx}] must be a (limit, rate) pair")
        limit, rate = entry
        _parse_rate(rate, f"{field_name}[{idx}].rate")
        if idx == last_idx:
            if limit is not None:
                raise ValueError(f"{field_name} must end with a None upper-limit bracket")
        else:
            if not _is_int(limit) or limit <= 0:
                raise ValueError(f"{field_name}[{idx}] limit must be a positive integer, got {limit!r}")
            if limit <= prev_limit:
                raise ValueError(
                    f"{field_name}[{idx}] limit {limit} must be strictly greater than {prev_limit}"
                )
            prev_limit = limit


def validate_tax_config(config: dict[str, Any]) -> dict[str, Any]:
    """Validate all integer-cent fields, monotonic brackets, rates, and quarterly weights."""
    if not isinstance(config, dict):
        raise ValueError("Tax config must be a dictionary")

    for field_name in _CENTS_FIELDS:
        if field_name not in config:
            raise ValueError(f"Missing required tax config field: {field_name}")
        val = config[field_name]
        if not _is_int(val) or val < 0:
            raise ValueError(f"{field_name} must be a non-negative integer in cents, got {val!r}")
        if field_name in _POSITIVE_CENTS_FIELDS and val <= 0:
            raise ValueError(f"{field_name} must be strictly positive, got {val!r}")

    for field_name in _RATE_FIELDS:
        if field_name not in config:
            raise ValueError(f"Missing required tax config field: {field_name}")
        _parse_rate(config[field_name], field_name)

    for field_name in _BRACKET_FIELDS:
        if field_name not in config:
            raise ValueError(f"Missing required tax config field: {field_name}")
        _validate_brackets(config[field_name], field_name)

    for field_name in _WEIGHT_FIELDS:
        if field_name not in config:
            raise ValueError(f"Missing required tax config field: {field_name}")
        weights = config[field_name]
        if not isinstance(weights, (list, tuple)) or len(weights) != 4:
            raise ValueError(f"{field_name} must contain exactly 4 quarterly weights")
        total = sum((_parse_rate(w, f"{field_name}[{i}]") for i, w in enumerate(weights)), Decimal("0"))
        if total != Decimal("1"):
            raise ValueError(f"{field_name} must sum to 1.00, got {total}")

    return config
