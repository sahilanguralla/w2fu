import type { ChipProps } from '@mui/material/Chip';
import type {
  SpendCategorizationRuleRecord,
  SpendCategorySource,
  SpendPeriod,
  SpendRuleCondition,
} from '@w2fu/shared';

export const SPEND_PERIOD_OPTIONS: readonly { value: SpendPeriod; label: string }[] = [
  { value: '1M', label: '1M' },
  { value: '3M', label: '3M' },
  { value: 'YTD', label: 'YTD' },
  { value: '1Y', label: '1Y' },
];

export interface MatchSourceBadge {
  label: string;
  color: ChipProps['color'];
}

export function getMatchSourceBadge(
  source: SpendCategorySource | null | undefined,
  mccCode?: string | null,
): MatchSourceBadge {
  switch (source) {
    case 'manual':
      return { label: 'Manual', color: 'primary' };
    case 'custom_rule':
      return { label: 'Custom Rule', color: 'secondary' };
    case 'actual_rule':
      return { label: 'Actual Rule', color: 'success' };
    case 'mcc':
      return { label: mccCode ? `MCC ${mccCode}` : 'MCC', color: 'info' };
    case 'keyword':
      return { label: 'Keyword', color: 'warning' };
    default:
      return { label: 'Uncategorized', color: 'default' };
  }
}

export function formatCompactSpend(cents: number): string {
  const dollars = cents / 100;
  const abs = Math.abs(dollars);
  const sign = dollars < 0 ? '-' : '';
  if (abs >= 1_000_000) {
    return `${sign}$${(abs / 1_000_000).toFixed(1)}M`;
  }
  if (abs >= 1_000) {
    return `${sign}$${(abs / 1_000).toFixed(abs >= 10_000 ? 0 : 1)}k`;
  }
  return `${sign}$${Math.round(abs)}`;
}

export function summarizeRuleCondition(cond: SpendRuleCondition): string {
  const fieldLabel = cond.field.replace(/_/g, ' ');
  const opLabel = cond.op.replace(/_/g, ' ');
  const valStr = Array.isArray(cond.value)
    ? cond.value.map(String).join(', ')
    : String(cond.value ?? '');
  return `${fieldLabel} ${opLabel} "${valStr}"`;
}

export function summarizeRuleConditions(rule: SpendCategorizationRuleRecord): string {
  if (!rule.conditions_json || rule.conditions_json.length === 0) {
    return 'No conditions';
  }
  const joiner = rule.conditions_op === 'or' ? ' OR ' : ' AND ';
  return rule.conditions_json.map(summarizeRuleCondition).join(joiner);
}

export function suggestMatchTextFromTransaction(payee: string, description: string): string {
  const raw = (payee || description || '').trim();
  if (!raw) return '';
  // Strip trailing store numbers / card noise while preserving recognizable merchant text
  const cleaned = raw
    .replace(/\s+#\d+\b.*$/, '')
    .replace(/\s+\d{4,}\b.*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || raw).slice(0, 60);
}
