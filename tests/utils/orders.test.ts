import { describe, it, expect } from "vitest";
import { discountLabelFor, presentOrder } from "@/utils/orders.js";

function order(overrides: Record<string, unknown> = {}) {
  return {
    id: "o1",
    orderNumber: 42,
    status: "UNFULFILLED",
    totalAmount: "20400",
    subtotal: "21000",
    shippingFee: "1500",
    paymentFee: "0",
    discount: "2100",
    paymentMethod: "COD",
    contactEmail: "ada@example.com",
    contactPhone: "+234 812 3456 789",
    companyName: null,
    notes: null,
    trackingNumber: null,
    shippingAddress: {},
    createdAt: new Date("2026-12-01"),
    items: [],
    ...overrides,
  } as any;
}

describe("discountLabelFor", () => {
  it("shows a coupon by its code", () => {
    expect(discountLabelFor({ couponCode: "SAVE10", firstOrderDiscountApplied: false })).toBe("SAVE10");
  });

  it("names the automatic first-order discount", () => {
    expect(discountLabelFor({ couponCode: null, firstOrderDiscountApplied: true })).toBe(
      "First order discount"
    );
  });

  it("is null when neither applied", () => {
    expect(discountLabelFor({ couponCode: null, firstOrderDiscountApplied: false })).toBeNull();
    expect(discountLabelFor({})).toBeNull();
  });
});

describe("presentOrder discount fields", () => {
  it("includes the coupon code and label for a coupon order", () => {
    const out = presentOrder(order({ couponCode: "SAVE10", firstOrderDiscountApplied: false }));
    expect(out).toMatchObject({
      discount: 2100,
      couponCode: "SAVE10",
      firstOrderDiscount: false,
      discountLabel: "SAVE10",
    });
  });

  it("flags a first-order discount without a coupon code", () => {
    const out = presentOrder(order({ couponCode: null, firstOrderDiscountApplied: true }));
    expect(out).toMatchObject({
      couponCode: null,
      firstOrderDiscount: true,
      discountLabel: "First order discount",
    });
  });

  it("is quiet for orders from before coupons existed", () => {
    const out = presentOrder(order({ discount: "0" }));
    expect(out).toMatchObject({
      discount: 0,
      couponCode: null,
      firstOrderDiscount: false,
      discountLabel: null,
    });
  });
});