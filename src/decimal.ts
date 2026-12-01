import { Decimal as BaseDecimal } from 'decimal.js';

/**
 * Exact decimal arithmetic configured to match Python's default 28-digit
 * context and ROUND_HALF_UP (round half away from zero).
 */
export const Decimal = BaseDecimal.clone({
  precision: 28,
  rounding: BaseDecimal.ROUND_HALF_UP,
  toExpNeg: -9,
  toExpPos: 28,
});

export type DecimalValue = BaseDecimal;

export const ZERO: DecimalValue = new Decimal(0);
export const ONE: DecimalValue = new Decimal(1);
export const HUNDRED: DecimalValue = new Decimal(100);

export function roundCents(value: DecimalValue): number {
  const rounded = value.toDecimalPlaces(0, BaseDecimal.ROUND_HALF_UP);
  const num = Number(rounded.toFixed(0));
  return Object.is(num, -0) ? 0 : num;
}

export function parseDecimal(value: unknown, fieldName: string): DecimalValue {
  if (typeof value === 'boolean' || value === null || value === undefined) {
    throw new Error(`${fieldName} is not a valid decimal: ${String(value)}`);
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error(`${fieldName} must be finite, got ${String(value)}`);
  }
  const str = typeof value === 'string' ? value.trim() : String(value);
  if (!str) {
    throw new Error(`${fieldName} is not a valid decimal: empty string`);
  }
  let dec: DecimalValue;
  try {
    dec = new Decimal(str);
  } catch {
    throw new Error(`${fieldName} is not a valid decimal: ${String(value)}`);
  }
  if (!dec.isFinite()) {
    throw new Error(`${fieldName} must be finite, got ${String(value)}`);
  }
  return dec;
}

export function parseRate(value: unknown, fieldName: string): DecimalValue {
  const dec = parseDecimal(value, fieldName);
  if (dec.lt(ZERO) || dec.gt(ONE)) {
    throw new Error(`${fieldName} must be in [0, 1], got ${dec.toString()}`);
  }
  return dec;
}
