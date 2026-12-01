import { describe, it, expect } from "vitest";
import {
  couponStatus,
  parseAmount,
  parseDate,
  parseWholeNumber,
  presentCoupon,
  validateDiscountRule,
} from "@/utils/discount-admin.js";

const NOW = new Date("2026-12-01T10:00:00Z");

describe("validateDiscountRule", () => {
  const ok = { type: "PERCENT", value: 10, maxDiscount: null, minSubtotal: null };

  it("accepts a plain percentage and a plain fixed amount", () => {
    expect(validateDiscountRule(ok)).toEqual({
      value: { type: "PERCENT", value: 10, maxDiscount: null, minSubtotal: null },
    });
    expect(validateDiscountRule({ ...ok, type: "FIXED", value: 2000 })).toMatchObject({
      value: { type: "FIXED", value: 2000 },
    });
  });

  it("rejects an unknown type and a missing or non-positive value", () => {
    expect(validateDiscountRule({ ...ok, type: "BOGO" })).toHaveProperty("error");
    expect(validateDiscountRule({ ...ok, value: undefined })).toEqual({ error: "value is required" });
    expect(validateDiscountRule({ ...ok, value: 0 })).toHaveProperty("error");
    expect(validateDiscountRule({ ...ok, value: -5 })).toHaveProperty("error");
    expect(validateDiscountRule({ ...ok, value: "abc" })).toHaveProperty("error");
  });

  it("caps a percentage at 100 but allows large fixed amounts", () => {
    expect(validateDiscountRule({ ...ok, value: 101 })).toHaveProperty("error");
    expect(validateDiscountRule({ ...ok, value: 100 })).toHaveProperty("value");
    expect(validateDiscountRule({ ...ok, type: "FIXED", value: 150000 })).toHaveProperty("value");
  });

  it("keeps the cap and minimum for a percentage, and drops the cap for a fixed amount", () => {
    expect(validateDiscountRule({ ...ok, maxDiscount: "5000", minSubtotal: 10000 })).toMatchObject({
      value: { maxDiscount: 5000, minSubtotal: 10000 },
    });
    expect(
      validateDiscountRule({ type: "FIXED", value: 2000, maxDiscount: 5000, minSubtotal: 10000 })
    ).toMatchObject({ value: { maxDiscount: null, minSubtotal: 10000 } });
  });

  it("rejects a zero cap or a negative minimum", () => {
    expect(validateDiscountRule({ ...ok, maxDiscount: 0 })).toHaveProperty("error");
    expect(validateDiscountRule({ ...ok, minSubtotal: -1 })).toHaveProperty("error");
  });
});

describe("parsers", () => {
  it("treat blank as null and round money to 2 decimals", () => {
    expect(parseAmount("", "x", { min: 0 })).toEqual({ value: null });
    expect(parseAmount(10.456, "x", { min: 0 })).toEqual({ value: 10.46 });
    expect(parseWholeNumber(undefined, "x", 1)).toEqual({ value: null });
  });

  it("reject fractions and values below the minimum for whole numbers", () => {
    expect(parseWholeNumber(1.5, "x", 1)).toHaveProperty("error");
    expect(parseWholeNumber(0, "x", 1)).toHaveProperty("error");
    expect(parseWholeNumber("20", "x", 1)).toEqual({ value: 20 });
  });

  it("parse ISO dates and reject nonsense", () => {
    expect(parseDate("2026-12-31T23:59:59+01:00", "d")).toHaveProperty("value");
    expect(parseDate("not a date", "d")).toHaveProperty("error");
    expect(parseDate(12345, "d")).toHaveProperty("error");
    expect(parseDate(null, "d")).toEqual({ value: null });
  });
});

describe("couponStatus", () => {
  const base = { isActive: true, startsAt: null, expiresAt: null, usageLimit: null };

  it("is active for an ordinary coupon", () => {
    expect(couponStatus(base, 0, NOW)).toBe("active");
  });

  it("reports disabled first, then expired, scheduled and used up", () => {
    expect(couponStatus({ ...base, isActive: false, expiresAt: new Date("2026-01-01") }, 0, NOW)).toBe("disabled");
    expect(couponStatus({ ...base, expiresAt: new Date("2026-11-30") }, 0, NOW)).toBe("expired");
    expect(couponStatus({ ...base, startsAt: new Date("2026-12-25") }, 0, NOW)).toBe("scheduled");
    expect(couponStatus({ ...base, usageLimit: 3 }, 3, NOW)).toBe("used_up");
    expect(couponStatus({ ...base, usageLimit: 3 }, 2, NOW)).toBe("active");
  });
});

describe("presentCoupon", () => {
  it("turns money into numbers and adds usage and status", () => {
    const out = presentCoupon(
      {
        id: "c1",
        code: "SAVE10",
        description: null,
        type: "PERCENT",
        value: "10.00",
        maxDiscount: "5000.00",
        minSubtotal: null,
        startsAt: null,
        expiresAt: null,
        usageLimit: 100,
        perUserLimit: 1,
        firstOrderOnly: false,
        isActive: true,
        createdAt: NOW,
        updatedAt: NOW,
      },
      7,
      NOW
    );
    expect(out).toMatchObject({ value: 10, maxDiscount: 5000, minSubtotal: null, timesUsed: 7, status: "active" });
  });
});