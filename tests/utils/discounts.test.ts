import { describe, it, expect } from "vitest";
import {
  evaluateCoupon,
  normalizeCouponCode,
  resolveDiscount,
  type CouponContext,
  type DiscountContext,
  type StoreSettingsRow,
} from "@/utils/discounts.js";
import { buildTotals, calculateDiscountKobo } from "@/utils/pricing.js";

const NOW = new Date("2026-12-01T10:00:00Z");
const SUBTOTAL = 2100000; // N21,000

function coupon(overrides: Record<string, unknown> = {}): CouponContext {
  return {
    coupon: {
      id: "c1",
      code: "SAVE10",
      type: "PERCENT",
      value: 10,
      maxDiscount: null,
      minSubtotal: null,
      startsAt: null,
      expiresAt: null,
      usageLimit: null,
      perUserLimit: 1,
      firstOrderOnly: false,
      isActive: true,
      ...overrides,
    } as CouponContext["coupon"],
    totalUsed: 0,
    userUsed: 0,
    userUnpaidCardUsed: 0,
  };
}

function evaluate(ctx: CouponContext | null, extra: Record<string, unknown> = {}) {
  return evaluateCoupon(ctx, {
    subtotalKobo: SUBTOTAL,
    paymentMethod: "COD",
    isFirstOrder: false,
    now: NOW,
    ...extra,
  });
}

describe("calculateDiscountKobo", () => {
  it("takes a percentage off the subtotal", () => {
    expect(calculateDiscountKobo({ type: "PERCENT", value: 10 }, SUBTOTAL)).toBe(210000);
  });

  it("rounds a percentage to the nearest kobo", () => {
    expect(calculateDiscountKobo({ type: "PERCENT", value: 12.5 }, 1001)).toBe(125);
  });

  it("takes a fixed naira amount off", () => {
    expect(calculateDiscountKobo({ type: "FIXED", value: 2000 }, SUBTOTAL)).toBe(200000);
  });

  it("respects the cap on a percentage", () => {
    expect(
      calculateDiscountKobo({ type: "PERCENT", value: 10, maxDiscount: 1000 }, SUBTOTAL)
    ).toBe(100000);
  });

  it("never goes above the subtotal", () => {
    expect(calculateDiscountKobo({ type: "FIXED", value: 50000 }, SUBTOTAL)).toBe(SUBTOTAL);
    expect(calculateDiscountKobo({ type: "PERCENT", value: 150 }, SUBTOTAL)).toBe(SUBTOTAL);
  });

  it("is zero for no rule, a zero or negative value, or an empty subtotal", () => {
    expect(calculateDiscountKobo(null, SUBTOTAL)).toBe(0);
    expect(calculateDiscountKobo({ type: "PERCENT", value: 0 }, SUBTOTAL)).toBe(0);
    expect(calculateDiscountKobo({ type: "FIXED", value: -5 }, SUBTOTAL)).toBe(0);
    expect(calculateDiscountKobo({ type: "FIXED", value: 100 }, 0)).toBe(0);
  });
});

describe("buildTotals with a discount", () => {
  it("discounts the subtotal only and charges the card fee after the discount", () => {
    const totals = buildTotals({
      subtotalKobo: SUBTOTAL,
      paymentMethod: "CARD",
      state: "Lagos",
      env: { FLAT_SHIPPING_FEE: "1500", CARD_FEE_PERCENT: "2" },
      discountKobo: 210000,
    });
    // 21,000 - 2,100 + 1,500 shipping = 20,400; 2% fee = 408
    expect(totals).toEqual({
      subtotal: 21000,
      shippingFee: 1500,
      paymentFee: 408,
      discount: 2100,
      total: 20808,
    });
  });

  it("never lets a discount exceed the subtotal", () => {
    const totals = buildTotals({
      subtotalKobo: 100000,
      paymentMethod: "COD",
      state: "Lagos",
      env: { FLAT_SHIPPING_FEE: "1500" },
      discountKobo: 999999,
    });
    expect(totals.discount).toBe(1000);
    expect(totals.total).toBe(1500);
  });
});

describe("normalizeCouponCode", () => {
  it("trims and upper-cases, and treats blanks as no code", () => {
    expect(normalizeCouponCode("  welcome10 ")).toBe("WELCOME10");
    expect(normalizeCouponCode("   ")).toBeNull();
    expect(normalizeCouponCode(undefined)).toBeNull();
    expect(normalizeCouponCode(42)).toBeNull();
  });
});

describe("evaluateCoupon", () => {
  it("accepts a good coupon and works out the discount", () => {
    expect(evaluate(coupon())).toMatchObject({ ok: true, discountKobo: 210000, couponId: "c1" });
  });

  it("gives the same answer for a missing coupon and a switched-off one", () => {
    const missing = evaluate(null);
    const off = evaluate(coupon({ isActive: false }));
    expect(missing).toMatchObject({ ok: false, failure: { reason: "NOT_FOUND" } });
    expect(off).toEqual(missing);
  });

  it("rejects a coupon that has not started yet", () => {
    const r = evaluate(coupon({ startsAt: new Date("2026-12-25T00:00:00Z") }));
    expect(r).toMatchObject({ ok: false, failure: { reason: "NOT_STARTED" } });
  });

  it("rejects an expired coupon, including at the exact expiry moment", () => {
    expect(evaluate(coupon({ expiresAt: new Date("2026-11-30T00:00:00Z") }))).toMatchObject({
      ok: false,
      failure: { reason: "EXPIRED" },
    });
    expect(evaluate(coupon({ expiresAt: NOW }))).toMatchObject({
      ok: false,
      failure: { reason: "EXPIRED" },
    });
  });

  it("enforces the minimum subtotal and says how far short the customer is", () => {
    const r = evaluate(coupon({ minSubtotal: 25000 }));
    expect(r).toMatchObject({ ok: false, failure: { reason: "MIN_SUBTOTAL" } });
    expect((r as { failure: { message: string } }).failure.message).toContain("4,000");
    expect(evaluate(coupon({ minSubtotal: 21000 }))).toMatchObject({ ok: true });
  });

  it("limits first-order-only coupons to new customers", () => {
    const c = coupon({ firstOrderOnly: true });
    expect(evaluate(c, { isFirstOrder: false })).toMatchObject({
      ok: false,
      failure: { reason: "FIRST_ORDER_ONLY" },
    });
    expect(evaluate(c, { isFirstOrder: true })).toMatchObject({ ok: true });
  });

  it("enforces the total usage limit", () => {
    const c = { ...coupon({ usageLimit: 5 }), totalUsed: 5 };
    expect(evaluate(c)).toMatchObject({ ok: false, failure: { reason: "USAGE_LIMIT" } });
    expect(evaluate({ ...c, totalUsed: 4 })).toMatchObject({ ok: true });
  });

  it("enforces the per-customer limit, and no limit when it is null", () => {
    const c = { ...coupon({ perUserLimit: 1 }), userUsed: 1 };
    expect(evaluate(c)).toMatchObject({ ok: false, failure: { reason: "USER_LIMIT" } });
    expect(evaluate({ ...c, coupon: { ...c.coupon, perUserLimit: null } })).toMatchObject({ ok: true });
  });

  it("does not count the customer's own unpaid card orders against a new card order", () => {
    // Placing the card order replaces those unpaid ones, so their use is given back.
    const c = { ...coupon({ perUserLimit: 1 }), userUsed: 1, totalUsed: 1, userUnpaidCardUsed: 1 };
    expect(evaluate(c, { paymentMethod: "CARD" })).toMatchObject({ ok: true });
    // A COD order does not replace them, so they still count.
    expect(evaluate(c, { paymentMethod: "COD" })).toMatchObject({
      ok: false,
      failure: { reason: "USER_LIMIT" },
    });
  });

  it("caps a percentage coupon at its max discount", () => {
    expect(evaluate(coupon({ maxDiscount: 1500 }))).toMatchObject({ ok: true, discountKobo: 150000 });
  });
});

const FIRST_ORDER_ON: StoreSettingsRow = {
  firstOrderDiscountEnabled: true,
  firstOrderDiscountType: "PERCENT",
  firstOrderDiscountValue: 10,
  firstOrderDiscountMax: null,
  firstOrderDiscountMinSubtotal: null,
};

function context(overrides: Partial<DiscountContext> = {}): DiscountContext {
  return {
    settings: { ...FIRST_ORDER_ON, firstOrderDiscountEnabled: false },
    isFirstOrder: false,
    couponCode: null,
    coupon: null,
    ...overrides,
  };
}

function resolve(ctx: DiscountContext) {
  return resolveDiscount(ctx, { subtotalKobo: SUBTOTAL, paymentMethod: "COD", now: NOW });
}

describe("resolveDiscount", () => {
  it("gives nothing when there is no coupon and the first-order discount is off", () => {
    expect(resolve(context({ isFirstOrder: true }))).toMatchObject({
      discountKobo: 0,
      source: null,
    });
  });

  it("applies the first-order discount to a new customer, with the admin's current settings", () => {
    const r = resolve(
      context({
        isFirstOrder: true,
        settings: { ...FIRST_ORDER_ON, firstOrderDiscountType: "FIXED", firstOrderDiscountValue: 3000 },
      })
    );
    expect(r).toMatchObject({ source: "first_order", discountKobo: 300000, firstOrderApplied: true });
  });

  it("skips the first-order discount below its minimum subtotal or for a returning customer", () => {
    const withMin = { ...FIRST_ORDER_ON, firstOrderDiscountMinSubtotal: 30000 };
    expect(resolve(context({ isFirstOrder: true, settings: withMin })).source).toBeNull();
    expect(resolve(context({ isFirstOrder: false, settings: FIRST_ORDER_ON })).source).toBeNull();
  });

  it("uses the coupon when it saves more than the first-order discount", () => {
    const r = resolve(
      context({
        isFirstOrder: true,
        settings: FIRST_ORDER_ON, // 10% = N2,100
        couponCode: "BIG",
        coupon: coupon({ code: "BIG", value: 20 }), // 20% = N4,200
      })
    );
    expect(r).toMatchObject({
      source: "coupon",
      couponCode: "BIG",
      couponId: "c1",
      discountKobo: 420000,
      firstOrderApplied: false,
    });
  });

  it("uses the first-order discount when it is bigger, and does not spend the coupon", () => {
    const r = resolve(
      context({
        isFirstOrder: true,
        settings: { ...FIRST_ORDER_ON, firstOrderDiscountValue: 25 },
        couponCode: "SAVE10",
        coupon: coupon(),
      })
    );
    expect(r).toMatchObject({ source: "first_order", couponId: null, couponCode: null });
    expect(r.couponError).toBeNull();
  });

  it("prefers the first-order discount on a tie so the coupon is not used up for nothing", () => {
    const r = resolve(context({ isFirstOrder: true, settings: FIRST_ORDER_ON, couponCode: "SAVE10", coupon: coupon() }));
    expect(r.source).toBe("first_order");
    expect(r.couponId).toBeNull();
  });

  it("never stacks the two", () => {
    const r = resolve(context({ isFirstOrder: true, settings: FIRST_ORDER_ON, couponCode: "BIG", coupon: coupon({ value: 20 }) }));
    expect(r.discountKobo).toBe(420000);
  });

  it("reports a failed code and still applies the first-order discount", () => {
    const r = resolve(
      context({ isFirstOrder: true, settings: FIRST_ORDER_ON, couponCode: "NOPE", coupon: null })
    );
    expect(r.source).toBe("first_order");
    expect(r.couponError).toMatchObject({ reason: "NOT_FOUND" });
    expect(r.info.couponError).toMatchObject({ reason: "NOT_FOUND" });
  });
});