from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from typing import Any

_ZERO = Decimal("0")
_ONE = Decimal("1")
_HUNDRED = Decimal("100")
_PCT_QUANT = Decimal("0.0001")


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _require_nonneg_int(value: Any, field_name: str) -> int:
    if not _is_int(value) or value < 0:
        raise ValueError(f"{field_name} must be a non-negative integer, got {value!r}")
    return value


def _parse_decimal(value: Any, field_name: str) -> Decimal:
    if isinstance(value, bool):
        raise ValueError(f"{field_name} must be numeric, got bool")
    try:
        dec = Decimal(str(value))
    except (InvalidOperation, ValueError, TypeError) as exc:
        raise ValueError(f"{field_name} is not a valid decimal: {value!r}") from exc
    if not dec.is_finite():
        raise ValueError(f"{field_name} must be finite, got {value!r}")
    return dec


def _parse_rate(value: Any, field_name: str) -> Decimal:
    dec = _parse_decimal(value, field_name)
    if dec < _ZERO or dec > _ONE:
        raise ValueError(f"{field_name} must be in [0, 1], got {dec}")
    return dec


def _round_cents(value: Decimal) -> int:
    return int(value.quantize(_ONE, rounding=ROUND_HALF_UP))


def _parse_date(value: Any) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if isinstance(value, str) and value:
        return date.fromisoformat(value[:10])
    return None


def compute_grant_allocation(grant: dict[str, Any]) -> tuple[Decimal, Decimal]:
    """Return (ca_pct, ny_pct) percentages in [0, 100] from workdays or explicit pcts."""
    ny_workdays = grant.get("ny_workdays")
    total_workdays = grant.get("total_workdays")

    if ny_workdays is not None and total_workdays is not None:
        if not _is_int(ny_workdays) or not _is_int(total_workdays):
            raise ValueError("ny_workdays and total_workdays must be integers")
        if total_workdays <= 0:
            raise ValueError(f"total_workdays must be > 0, got {total_workdays}")
        if ny_workdays < 0 or ny_workdays > total_workdays:
            raise ValueError(
                f"ny_workdays ({ny_workdays}) must be between 0 and total_workdays ({total_workdays})"
            )
        ny_pct = (Decimal(ny_workdays) / Decimal(total_workdays) * _HUNDRED).quantize(
            _PCT_QUANT, rounding=ROUND_HALF_UP
        )
        ca_pct = _HUNDRED - ny_pct
        return (ca_pct, ny_pct)

    raw_ny = grant.get("ny_allocation_pct")
    raw_ca = grant.get("ca_allocation_pct")
    if raw_ny is None and raw_ca is None:
        return (_HUNDRED, _ZERO)

    if raw_ny is not None and raw_ca is None:
        ny_pct = _parse_decimal(raw_ny, "ny_allocation_pct")
        if ny_pct < _ZERO or ny_pct > _HUNDRED:
            raise ValueError(f"ny_allocation_pct must be in [0, 100], got {ny_pct}")
        return (_HUNDRED - ny_pct, ny_pct)

    if raw_ny is None and raw_ca is not None:
        ca_pct = _parse_decimal(raw_ca, "ca_allocation_pct")
        if ca_pct < _ZERO or ca_pct > _HUNDRED:
            raise ValueError(f"ca_allocation_pct must be in [0, 100], got {ca_pct}")
        return (ca_pct, _HUNDRED - ca_pct)

    ca_pct = _parse_decimal(raw_ca, "ca_allocation_pct")
    ny_pct = _parse_decimal(raw_ny, "ny_allocation_pct")
    if ca_pct < _ZERO or ca_pct > _HUNDRED:
        raise ValueError(f"ca_allocation_pct must be in [0, 100], got {ca_pct}")
    if ny_pct < _ZERO or ny_pct > _HUNDRED:
        raise ValueError(f"ny_allocation_pct must be in [0, 100], got {ny_pct}")
    if ca_pct + ny_pct > _HUNDRED:
        raise ValueError(
            f"ca_allocation_pct ({ca_pct}) + ny_allocation_pct ({ny_pct}) cannot exceed 100"
        )
    return (ca_pct, ny_pct)


def _resolve_grant(
    vest: dict[str, Any],
    grants_by_id: dict[int, dict[str, Any]],
    grants_by_label: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    grant_id = vest.get("grant_id")
    if grant_id is not None and _is_int(grant_id) and grant_id in grants_by_id:
        return grants_by_id[grant_id]
    grant_label = vest.get("grant_label")
    if isinstance(grant_label, str) and grant_label in grants_by_label:
        return grants_by_label[grant_label]
    raise ValueError(f"Vest references unknown grant: grant_id={grant_id!r}, grant_label={grant_label!r}")


def project_rsu_year(
    grants: list[dict[str, Any]],
    vests: list[dict[str, Any]],
    tax_year: int,
    *,
    scenario_price_cents: int | None = None,
    fed_supp_rate: Decimal = Decimal("0.22"),
    ca_supp_rate: Decimal = Decimal("0.1023"),
    ny_supp_rate: Decimal = Decimal("0.1170"),
) -> dict[str, Any]:
    """Project annual RSU gross income, CA/NY sourcing, and supplemental sell-to-cover withholding."""
    if not _is_int(tax_year) or tax_year < 2000 or tax_year > 2099:
        raise ValueError(f"Invalid tax_year: {tax_year!r}")
    if scenario_price_cents is not None:
        _require_nonneg_int(scenario_price_cents, "scenario_price_cents")

    fed_rate = _parse_rate(fed_supp_rate, "fed_supp_rate")
    ca_rate = _parse_rate(ca_supp_rate, "ca_supp_rate")
    ny_rate = _parse_rate(ny_supp_rate, "ny_supp_rate")

    grants_by_id = {int(g["id"]): g for g in grants if g.get("id") is not None}
    grants_by_label = {str(g["grant_label"]): g for g in grants if g.get("grant_label")}

    year_vests: list[tuple[date, int, int, dict[str, Any]]] = []
    for idx, vest in enumerate(vests):
        v_date = _parse_date(vest.get("vest_date"))
        if v_date is None or v_date.year != tax_year:
            continue
        gid = int(vest["grant_id"]) if _is_int(vest.get("grant_id")) else 0
        vid = int(vest["id"]) if _is_int(vest.get("id")) else idx
        year_vests.append((v_date, gid, vid, vest))

    year_vests.sort(key=lambda entry: (entry[0], entry[1], entry[2]))

    vested_gross_cents = 0
    projected_gross_cents = 0
    ny_sourced_cents = 0
    ca_sourced_cents = 0
    actual_total_taxes_cents = 0
    projected_fed_wh_cents = 0
    projected_ca_wh_cents = 0
    projected_ny_wh_cents = 0
    user_gross_cents = 0
    spouse_gross_cents = 0
    vest_events: list[dict[str, Any]] = []

    for v_date, _gid, _vid, vest in year_vests:
        grant = _resolve_grant(vest, grants_by_id, grants_by_label)
        ca_pct, ny_pct = compute_grant_allocation(grant)
        shares = _parse_decimal(vest.get("shares") or 0, "shares")
        if shares < _ZERO:
            raise ValueError(f"shares must be non-negative, got {shares}")

        status = str(vest.get("status") or "projected").lower()
        if status not in ("vested", "projected"):
            raise ValueError(f"Unsupported vest status: {status!r}")

        if status == "vested":
            if vest.get("actual_gross_cents") is not None:
                gross_cents = _require_nonneg_int(vest["actual_gross_cents"], "actual_gross_cents")
                if vest.get("actual_fmv_cents") is not None:
                    price_cents = _require_nonneg_int(vest["actual_fmv_cents"], "actual_fmv_cents")
                elif shares > _ZERO:
                    price_cents = _round_cents(Decimal(gross_cents) / shares)
                else:
                    price_cents = 0
            elif vest.get("actual_fmv_cents") is not None:
                price_cents = _require_nonneg_int(vest["actual_fmv_cents"], "actual_fmv_cents")
                gross_cents = _round_cents(shares * Decimal(price_cents))
            else:
                price_cents = 0
                gross_cents = 0
            vested_gross_cents += gross_cents
        else:
            raw_assumed = grant.get("assumed_share_price_cents")
            price_cents = (
                scenario_price_cents
                if scenario_price_cents is not None
                else _require_nonneg_int(raw_assumed or 0, "assumed_share_price_cents")
            )
            gross_cents = _round_cents(shares * Decimal(price_cents))
            projected_gross_cents += gross_cents

        owner = str(grant.get("owner") or "user").lower()
        if owner == "spouse":
            spouse_gross_cents += gross_cents
        else:
            user_gross_cents += gross_cents

        vest_ny_cents = _round_cents(Decimal(gross_cents) * ny_pct / _HUNDRED)
        if ca_pct + ny_pct == _HUNDRED:
            vest_ca_cents = gross_cents - vest_ny_cents
        else:
            vest_ca_cents = _round_cents(Decimal(gross_cents) * ca_pct / _HUNDRED)

        ny_sourced_cents += vest_ny_cents
        ca_sourced_cents += vest_ca_cents

        if status == "vested" and vest.get("total_taxes_cents") is not None:
            actual_taxes: int | None = _require_nonneg_int(
                vest["total_taxes_cents"], "total_taxes_cents"
            )
            actual_total_taxes_cents += actual_taxes
            fed_wh = 0
            ca_wh = 0
            ny_wh = 0
            taxes_used = actual_taxes
        else:
            actual_taxes = None
            fed_wh = _round_cents(Decimal(gross_cents) * fed_rate)
            ca_wh = _round_cents(Decimal(vest_ca_cents) * ca_rate)
            ny_wh = _round_cents(Decimal(vest_ny_cents) * ny_rate)
            projected_fed_wh_cents += fed_wh
            projected_ca_wh_cents += ca_wh
            projected_ny_wh_cents += ny_wh
            taxes_used = fed_wh + ca_wh + ny_wh

        vest_events.append(
            {
                "id": vest.get("id"),
                "grant_id": grant.get("id", vest.get("grant_id")),
                "grant_label": str(grant.get("grant_label") or ""),
                "ticker": str(grant.get("ticker") or ""),
                "owner": owner,
                "vest_date": v_date.isoformat(),
                "shares": str(shares),
                "status": status,
                "price_cents": price_cents,
                "gross_cents": gross_cents,
                "ca_allocation_pct": str(ca_pct),
                "ny_allocation_pct": str(ny_pct),
                "ca_sourced_cents": vest_ca_cents,
                "ny_sourced_cents": vest_ny_cents,
                "actual_total_taxes_cents": actual_taxes,
                "projected_fed_wh_cents": fed_wh,
                "projected_ca_wh_cents": ca_wh,
                "projected_ny_wh_cents": ny_wh,
                "total_taxes_cents": taxes_used,
            }
        )

    total_gross_cents = vested_gross_cents + projected_gross_cents
    total_projected_wh_cents = projected_fed_wh_cents + projected_ca_wh_cents + projected_ny_wh_cents

    return {
        "tax_year": tax_year,
        "total_gross_cents": total_gross_cents,
        "vested_gross_cents": vested_gross_cents,
        "projected_gross_cents": projected_gross_cents,
        "user_gross_cents": user_gross_cents,
        "spouse_gross_cents": spouse_gross_cents,
        "ny_sourced_cents": ny_sourced_cents,
        "ca_sourced_cents": ca_sourced_cents,
        "actual_total_taxes_cents": actual_total_taxes_cents,
        "projected_fed_wh_cents": projected_fed_wh_cents,
        "projected_ca_wh_cents": projected_ca_wh_cents,
        "projected_ny_wh_cents": projected_ny_wh_cents,
        "total_projected_wh_cents": total_projected_wh_cents,
        "vest_events": vest_events,
    }
