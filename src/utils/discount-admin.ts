// Input checking and presentation for the admin side of discounts (coupons and the
// first-order discount). The rule fields are shared, so both forms validate the same way.

export type RuleType = "PERCENT" | "FIXED";

export type ParseResult<T> = { error: string } | { value: T };

const MAX_AMOUNT = 1_000_000_000; // comfortably inside DECIMAL(12,2)

function isBlank(v: unknown): boolean {
  return v === undefined || v === null || v === "";
}

/** A money-like number with at most 2 decimals; null for blank. */
export function parseAmount(
  v: unknown,
  name: string,
  opts: { min: number; exclusiveMin?: boolean }
): ParseResult<number | null> {
  if (isBlank(v)) return { value: null };
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return { error: `${name} must be a number` };
  if (n > MAX_AMOUNT) return { error: `${name} is too large` };
  if (opts.exclusiveMin ? n <= opts.min : n < opts.min) {
    return {
      error: opts.exclusiveMin
        ? `${name} must be greater than ${opts.min}`
        : `${name} must be at least ${opts.min}`,
    };
  }
  return { value: Math.round(n * 100) / 100 };
}

/** A whole number of at least min; null for blank. */
export function parseWholeNumber(v: unknown, name: string, min: number): ParseResult<number | null> {
  if (isBlank(v)) return { value: null };
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < min) return { error: `${name} must be a whole number of at least ${min}` };
  if (n > 1_000_000_000) return { error: `${name} is too large` };
  return { value: n };
}

/** An ISO date or datetime; null for blank. Send full datetimes (e.g. 2026-12-31T23:59:59+01:00). */
export function parseDate(v: unknown, name: string): ParseResult<Date | null> {
  if (isBlank(v)) return { value: null };
  if (typeof v !== "string") return { error: `${name} must be an ISO date string` };
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return { error: `${name} is not a valid date` };
  return { value: d };
}

export type DiscountRuleInput = {
  type: RuleType;
  value: number;
  maxDiscount: number | null;
  minSubtotal: number | null;
};

/**
 * Checks the fields every discount has: type, value, optional cap, optional minimum subtotal.
 * A percentage must be 1-100. The cap only means something for a percentage, so it is dropped
 * for a fixed amount rather than stored and ignored.
 */
export function validateDiscountRule(input: {
  type: unknown;
  value: unknown;
  maxDiscount: unknown;
  minSubtotal: unknown;
}): ParseResult<DiscountRuleInput> {
  if (input.type !== "PERCENT" && input.type !== "FIXED") {
    return { error: "type must be 'PERCENT' or 'FIXED'" };
  }

  if (isBlank(input.value)) return { error: "value is required" };
  const value = parseAmount(input.value, "value", { min: 0, exclusiveMin: true });
  if ("error" in value) return value;
  if (input.type === "PERCENT" && (value.value as number) > 100) {
    return { error: "A percentage discount can't be more than 100" };
  }

  const max = parseAmount(input.maxDiscount, "maxDiscount", { min: 0, exclusiveMin: true });
  if ("error" in max) return max;

  const min = parseAmount(input.minSubtotal, "minSubtotal", { min: 0 });
  if ("error" in min) return min;

  return {
    value: {
      type: input.type,
      value: value.value as number,
      maxDiscount: input.type === "PERCENT" ? max.value : null,
      minSubtotal: min.value,
    },
  };
}

export type CouponStatus = "active" | "scheduled" | "expired" | "disabled" | "used_up";

export function couponStatus(
  c: {
    isActive: boolean;
    startsAt: Date | null;
    expiresAt: Date | null;
    usageLimit: number | null;
  },
  timesUsed: number,
  now: Date = new Date()
): CouponStatus {
  if (!c.isActive) return "disabled";
  if (c.expiresAt && c.expiresAt <= now) return "expired";
  if (c.startsAt && c.startsAt > now) return "scheduled";
  if (c.usageLimit != null && timesUsed >= c.usageLimit) return "used_up";
  return "active";
}

type CouponForPresentation = {
  id: string;
  code: string;
  description: string | null;
  type: RuleType;
  value: unknown;
  maxDiscount: unknown;
  minSubtotal: unknown;
  startsAt: Date | null;
  expiresAt: Date | null;
  usageLimit: number | null;
  perUserLimit: number | null;
  firstOrderOnly: boolean;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
};

const num = (v: unknown) => (v == null ? null : Number(v));

/** The coupon as the admin screens see it: money as numbers, plus live usage and a status. */
export function presentCoupon(c: CouponForPresentation, timesUsed: number, now: Date = new Date()) {
  return {
    id: c.id,
    code: c.code,
    description: c.description,
    type: c.type,
    value: Number(c.value),
    maxDiscount: num(c.maxDiscount),
    minSubtotal: num(c.minSubtotal),
    startsAt: c.startsAt,
    expiresAt: c.expiresAt,
    usageLimit: c.usageLimit,
    perUserLimit: c.perUserLimit,
    firstOrderOnly: c.firstOrderOnly,
    isActive: c.isActive,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    timesUsed,
    status: couponStatus(c, timesUsed, now),
  };
}