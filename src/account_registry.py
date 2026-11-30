from __future__ import annotations

from typing import Any

from src.state_registry import DEFAULT_HOUSEHOLD_SETTINGS, get_owner_display_map

OWNER_DISPLAY_FOLDERS: dict[str, str] = get_owner_display_map(DEFAULT_HOUSEHOLD_SETTINGS)

DEFAULT_ASSUMPTIONS_BY_WRAPPER: dict[str, dict[str, Any]] = {
    "taxable": {
        "qualified_div_pct": 0.0,
        "us_treasury_interest_pct": 0.0,
        "notes": "Conservative default: 100% ordinary & state-taxable until overridden or superseded by 1099.",
    },
    "hsa": {
        "qualified_div_pct": 0.0,
        "us_treasury_interest_pct": 0.0,
        "notes": "HSA: excluded from Federal income, taxable in California (non-conformity).",
    },
    "tax_deferred_401k_ira": {
        "notes": "Tax-deferred retirement account: excluded from current-year taxable income.",
    },
    "roth": {
        "notes": "Roth account: qualified growth/distributions excluded from taxable income.",
    },
    "529": {
        "notes": "529 education savings: excluded from current-year taxable income.",
    },
    "credit_card": {
        "notes": "Credit card statement: non-taxable debt/purchase activity and IRS purchase rebates.",
    },
}


def infer_owner_from_text(
    text: str,
    owner_settings: dict[str, Any] | None = None,
) -> str | None:
    """Infer household owner ('user', 'spouse', or 'joint') from configured keywords."""
    lowered = (text or "").lower()
    if not lowered:
        return None

    owners_cfg = (
        owner_settings.get("owners", {})
        if isinstance(owner_settings, dict) and "owners" in owner_settings
        else (owner_settings if isinstance(owner_settings, dict) else DEFAULT_HOUSEHOLD_SETTINGS["owners"])
    )

    def _matches(role: str) -> bool:
        entry = owners_cfg.get(role) or {}
        if not isinstance(entry, dict):
            return False
        keywords = entry.get("keywords") or []
        return any(
            isinstance(kw, str) and kw.strip() and kw.strip().lower() in lowered
            for kw in keywords
        )

    has_user = _matches("user")
    has_spouse = _matches("spouse")
    has_joint = _matches("joint") or "co-owners" in lowered or "joint with right of survivorship" in lowered
    if has_user and has_spouse:
        return "joint"
    if has_joint and not (has_user ^ has_spouse):
        return "joint"
    if has_user:
        return "user"
    if has_spouse:
        return "spouse"
    return None


class AccountRegistry:
    """Resolves parsed PDF statements to persistent Postgres account wrappers."""

    def __init__(self, db: Any) -> None:
        self.db = db

    def resolve_or_create(
        self,
        *,
        institution: str,
        account_last4: str = "",
        plan_number: str = "",
        owner: str = "joint",
        tax_wrapper: str = "taxable",
        label: str = "",
    ) -> dict[str, Any]:
        clean_inst = (institution or "Unknown Institution").strip()
        clean_last4 = (account_last4 or "").strip()
        clean_plan = (plan_number or "").strip()
        resolved_owner = owner if owner in ("user", "spouse", "joint") else "joint"
        resolved_wrapper = (
            tax_wrapper
            if tax_wrapper
            in ("taxable", "hsa", "tax_deferred_401k_ira", "roth", "529", "credit_card")
            else "taxable"
        )
        resolved_label = (label or "").strip()
        if not resolved_label:
            suffix = f" (****{clean_last4})" if clean_last4 else ""
            resolved_label = f"{clean_inst}{suffix}"

        assumptions = dict(DEFAULT_ASSUMPTIONS_BY_WRAPPER.get(resolved_wrapper, {}))
        return self.db.upsert_account(
            institution=clean_inst,
            account_label=resolved_label,
            account_last4=clean_last4,
            owner=resolved_owner,
            tax_wrapper=resolved_wrapper,
            plan_number=clean_plan,
            assumptions_json=assumptions,
            is_active=True,
        )
