import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { checkout } from "@/routes/checkout.js";
import { withMocks } from "../utils/with-mocks.js";
import { resetFezCache } from "@/utils/fez.js";

const mockTx = {
  productVariant: {
    updateMany: vi.fn(),
  },
  order: {
    create: vi.fn(),
    updateMany: vi.fn(),
  },
  payment: {
    create: vi.fn(),
  },
  cartItem: {
    deleteMany: vi.fn(),
  },
  coupon: { findUnique: vi.fn() },
  couponRedemption: {
    count: vi.fn(async () => 0),
    create: vi.fn(),
    updateMany: vi.fn(),
  },
  $queryRaw: vi.fn(),
};

// Defaults describe a returning customer with no coupon and the first-order discount switched off,
// so the older tests price exactly as before. Tests that exercise discounts override these.
const mockPrisma = {
  user: { findUnique: vi.fn() },
  cart: { findUnique: vi.fn() },
  address: { create: vi.fn() },
  // Typed as returning anything, so tests can hand back a settings row or a coupon, not just null.
  storeSettings: { findUnique: vi.fn(async (): Promise<unknown> => null) },
  order: { count: vi.fn(async () => 1) },
  coupon: { findUnique: vi.fn(async (): Promise<unknown> => null) },
  couponRedemption: { count: vi.fn(async () => 0) },
  $transaction: vi.fn(async (fn: any) => fn(mockTx)),
};

function aCoupon(overrides: any = {}) {
  return {
    id: "c1",
    code: "SAVE10",
    type: "PERCENT",
    value: "10",
    maxDiscount: null,
    minSubtotal: null,
    startsAt: null,
    expiresAt: null,
    usageLimit: null,
    perUserLimit: 1,
    firstOrderOnly: false,
    isActive: true,
    ...overrides,
  };
}

const FIRST_ORDER_ON = {
  firstOrderDiscountEnabled: true,
  firstOrderDiscountType: "PERCENT",
  firstOrderDiscountValue: "10",
  firstOrderDiscountMax: null,
  firstOrderDiscountMinSubtotal: null,
};

const mockSupabase = { auth: { getUser: vi.fn() } };

const authedUser = { id: "u1", supabaseId: "user-id", role: "CUSTOMER" };
const ENV = { FLAT_SHIPPING_FEE: "1500", CARD_FEE_PERCENT: "2" };

function mockAsAuthedUser() {
  mockSupabase.auth.getUser.mockResolvedValueOnce({
    data: { user: { id: "user-id", email: "customer@example.com" } },
    error: null,
  } as any);
  mockPrisma.user.findUnique.mockResolvedValueOnce(authedUser as any);
}

function cartWith(items: any[]) {
  return { id: "cart-1", userId: "u1", items };
}

function cartItem(overrides: any = {}) {
  return {
    id: "ci1",
    cartId: "cart-1",
    pricingType: "carton",
    quantity: 1,
    productVariant: {
      id: "v1",
      unitsPerCarton: 12,
      cartonPrice: "21000",
      piecePrice: "2000",
      stockLevel: 50,
      product: { id: "p1", name: "Indomie" },
    },
    ...overrides,
  };
}

const validBody = {
  paymentMethod: "COD",
  contact: { email: "ada@example.com", phone: "+234 812 3456 789" },
  shippingAddress: {
    fullName: "Ada N",
    phone: "+234 812 3456 789",
    street: "25 City Drive",
    city: "Victoria Island",
    state: "Lagos",
    lga: "Eti-Osa",
    country: "Nigeria",
  },
};

function createdOrder(overrides: any = {}) {
  return {
    id: "o1",
    orderNumber: 42,
    status: "PENDING_PAYMENT",
    totalAmount: "22500",
    subtotal: "21000",
    shippingFee: "1500",
    paymentFee: "0",
    discount: "0",
    paymentMethod: "COD",
    contactEmail: "ada@example.com",
    contactPhone: "+234 812 3456 789",
    companyName: null,
    notes: null,
    trackingNumber: null,
    shippingAddress: validBody.shippingAddress,
    createdAt: new Date(),
    items: [],
    ...overrides,
  };
}

function post(body: unknown) {
  return withMocks(checkout, { prisma: mockPrisma, supabase: mockSupabase }).request(
    "/",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer fake-token",
      },
      body: JSON.stringify(body),
    },
    ENV
  );
}

function getQuote(query = "") {
  return withMocks(checkout, { prisma: mockPrisma, supabase: mockSupabase }).request(
    `/quote${query}`,
    { headers: { Authorization: "Bearer fake-token" } },
    ENV
  );
}

describe("GET /checkout/quote", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns totals for both payment methods", async () => {
    mockAsAuthedUser();
    mockPrisma.cart.findUnique.mockResolvedValueOnce(cartWith([cartItem()]));

    const res = await getQuote("?state=Lagos");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.quotes.COD).toEqual({
      subtotal: 21000,
      shippingFee: 1500,
      paymentFee: 0,
      discount: 0,
      total: 22500,
    });
    expect(body.quotes.CARD).toMatchObject({ paymentFee: 450, total: 22950 });
  });

  it("rejects an empty cart", async () => {
    mockAsAuthedUser();
    mockPrisma.cart.findUnique.mockResolvedValueOnce(cartWith([]));
    const res = await getQuote();
    expect(res.status).toBe(400);
  });
});

describe("shipping from Fez", () => {
  const FEZ_ENV = {
    ...ENV,
    FEZ_USER_ID: "G-1",
    FEZ_PASSWORD: "pw",
    FEZ_BASE_URL: "https://fez.test/v1",
  };
  const fetchMock = vi.fn();

  function quoteWithFez(query: string) {
    return withMocks(checkout, { prisma: mockPrisma, supabase: mockSupabase }).request(
      `/quote${query}`,
      { headers: { Authorization: "Bearer fake-token" } },
      FEZ_ENV
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    resetFezCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses Fez's delivery cost for the state in the quote", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: "Success",
            authDetails: { authToken: "t" },
            orgDetails: { "secret-key": "s" },
          })
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: "Success", totalCost: 6450 }))
      );
    mockAsAuthedUser();
    mockPrisma.cart.findUnique.mockResolvedValueOnce(cartWith([cartItem()]));

    const body = await (await quoteWithFez("?state=Kano")).json();

    expect(body.quotes.COD).toMatchObject({ shippingFee: 6450, total: 27450 });
    expect(body.quotes.CARD).toMatchObject({ shippingFee: 6450 });
  });

  it("falls back to the flat fee when Fez is down", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockRejectedValue(new Error("network down"));
    mockAsAuthedUser();
    mockPrisma.cart.findUnique.mockResolvedValueOnce(cartWith([cartItem()]));

    const res = await quoteWithFez("?state=Kano");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.quotes.COD).toMatchObject({ shippingFee: 1500, total: 22500 });
  });

  it("uses the flat fee when no state has been chosen yet", async () => {
    mockAsAuthedUser();
    mockPrisma.cart.findUnique.mockResolvedValueOnce(cartWith([cartItem()]));

    const body = await (await quoteWithFez("")).json();

    expect(body.quotes.COD).toMatchObject({ shippingFee: 1500 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("POST /checkout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects an invalid body", async () => {
    mockAsAuthedUser();
    const res = await post({ ...validBody, paymentMethod: "PAYPAL" });
    expect(res.status).toBe(400);
    expect(mockPrisma.cart.findUnique).not.toHaveBeenCalled();
  });

  it("requires a local government area", async () => {
    mockAsAuthedUser();
    const { lga: _lga, ...withoutLga } = validBody.shippingAddress;
    const res = await post({ ...validBody, shippingAddress: withoutLga });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("lga");
    expect(mockPrisma.cart.findUnique).not.toHaveBeenCalled();
  });

  it("rejects a local government that is not in the chosen state", async () => {
    mockAsAuthedUser();
    // Ikeja is in Lagos, not Oyo.
    const res = await post({
      ...validBody,
      shippingAddress: { ...validBody.shippingAddress, state: "Oyo", lga: "Ikeja" },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("local government");
    expect(mockPrisma.cart.findUnique).not.toHaveBeenCalled();
  });

  it("rejects a state that does not exist", async () => {
    mockAsAuthedUser();
    const res = await post({
      ...validBody,
      shippingAddress: { ...validBody.shippingAddress, state: "Atlantis" },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("state");
  });

  it("requires a checkoutMode for card payments", async () => {
    mockAsAuthedUser();
    const res = await post({ ...validBody, paymentMethod: "CARD" });
    expect(res.status).toBe(400);
  });

  it("rejects an empty cart", async () => {
    mockAsAuthedUser();
    mockPrisma.cart.findUnique.mockResolvedValueOnce(cartWith([]));
    const res = await post(validBody);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/empty/i);
  });

  it("returns 409 when stock is short, counting cartons as pieces", async () => {
    mockAsAuthedUser();
    // 5 cartons x 12 = 60 pieces needed, only 50 in stock
    mockPrisma.cart.findUnique.mockResolvedValueOnce(
      cartWith([cartItem({ quantity: 5 })])
    );
    const res = await post(validBody);
    const body = await res.json();
    expect(res.status).toBe(409);
    expect(body.shortages[0]).toEqual({ name: "Indomie", requested: 60, available: 50 });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("combines carton and piece lines of the same variant for the stock check", async () => {
    mockAsAuthedUser();
    const variant = cartItem().productVariant;
    mockPrisma.cart.findUnique.mockResolvedValueOnce(
      cartWith([
        cartItem({ id: "a", pricingType: "carton", quantity: 4, productVariant: { ...variant, stockLevel: 50 } }), // 48
        cartItem({ id: "b", pricingType: "piece", quantity: 3, productVariant: { ...variant, stockLevel: 50 } }), // +3 = 51
      ])
    );
    const res = await post(validBody);
    expect(res.status).toBe(409);
  });

  it("places a COD order: deducts stock in pieces, stays pending until an admin confirms, clears the cart, no payment row", async () => {
    mockAsAuthedUser();
    mockPrisma.cart.findUnique.mockResolvedValueOnce(cartWith([cartItem()]));
    mockTx.productVariant.updateMany.mockResolvedValueOnce({ count: 1 });
    mockTx.order.create.mockResolvedValueOnce(createdOrder());

    const res = await post(validBody);
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(mockTx.productVariant.updateMany).toHaveBeenCalledWith({
      where: { id: "v1", stockLevel: { gte: 12 } },
      data: { stockLevel: { decrement: 12 } },
    });
    expect(mockTx.order.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "PENDING_PAYMENT",
          paymentMethod: "COD",
          subtotal: 21000,
          shippingFee: 1500,
          paymentFee: 0,
          totalAmount: 22500,
        }),
      })
    );
    expect(mockTx.cartItem.deleteMany).toHaveBeenCalledWith({ where: { cartId: "cart-1" } });
    expect(mockTx.payment.create).not.toHaveBeenCalled();
    expect(body.order.reference).toBe("OG-000042");
    expect(body.payment).toBeUndefined();
  });

  it("returns 409 when a COD stock decrement loses a race", async () => {
    mockAsAuthedUser();
    mockPrisma.cart.findUnique.mockResolvedValueOnce(cartWith([cartItem()]));
    mockTx.productVariant.updateMany.mockResolvedValueOnce({ count: 0 });

    const res = await post(validBody);

    expect(res.status).toBe(409);
    expect(mockTx.order.create).not.toHaveBeenCalled();
  });

  it("creates a pending card order with a payment, leaving stock and cart alone", async () => {
    mockAsAuthedUser();
    mockPrisma.cart.findUnique.mockResolvedValueOnce(cartWith([cartItem()]));
    mockTx.order.create.mockResolvedValueOnce(
      createdOrder({ status: "PENDING_PAYMENT", paymentMethod: "CARD", paymentFee: "450", totalAmount: "22950" })
    );
    mockTx.payment.create.mockImplementationOnce(async ({ data }: any) => ({ ...data }));

    const res = await post({ ...validBody, paymentMethod: "CARD", checkoutMode: "INLINE" });
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(mockTx.productVariant.updateMany).not.toHaveBeenCalled();
    expect(mockTx.cartItem.deleteMany).not.toHaveBeenCalled();
    expect(mockTx.order.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "PENDING_PAYMENT",
          paymentFee: 450,
          totalAmount: 22950,
        }),
      })
    );
    expect(body.payment.amount).toBe(22950);
    expect(body.payment.checkoutMode).toBe("INLINE");
    expect(body.payment.reference).toMatch(/^OG42-[A-Z0-9]{10}$/);
  });

  it("saves the address when asked, without failing the order if that errors", async () => {
    mockAsAuthedUser();
    mockPrisma.cart.findUnique.mockResolvedValueOnce(cartWith([cartItem()]));
    mockTx.productVariant.updateMany.mockResolvedValueOnce({ count: 1 });
    mockTx.order.create.mockResolvedValueOnce(createdOrder());
    mockPrisma.address.create.mockRejectedValueOnce(new Error("db hiccup"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await post({ ...validBody, saveAddress: true });

    expect(res.status).toBe(201);
    expect(mockPrisma.address.create).toHaveBeenCalled();
  });
});

describe("discounts on the quote", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("applies a valid coupon to both payment methods and says which discount was used", async () => {
    mockAsAuthedUser();
    mockPrisma.cart.findUnique.mockResolvedValueOnce(cartWith([cartItem()]));
    mockPrisma.coupon.findUnique.mockResolvedValueOnce(aCoupon());

    const body = await (await getQuote("?state=Lagos&coupon=save10")).json();

    // 10% of 21,000 = 2,100 off the subtotal; shipping is not discounted
    expect(body.quotes.COD).toEqual({
      subtotal: 21000,
      shippingFee: 1500,
      paymentFee: 0,
      discount: 2100,
      total: 20400,
    });
    // the 2% card fee is charged on what the customer would otherwise pay: 20,400 -> 408
    expect(body.quotes.CARD).toMatchObject({ discount: 2100, paymentFee: 408, total: 20808 });
    expect(body.discounts.COD).toMatchObject({
      source: "coupon",
      couponCode: "SAVE10",
      amount: 2100,
      couponError: null,
    });
    expect(mockPrisma.coupon.findUnique).toHaveBeenCalledWith({ where: { code: "SAVE10" } });
  });

  it("reports why a bad code was not applied instead of failing the quote", async () => {
    mockAsAuthedUser();
    mockPrisma.cart.findUnique.mockResolvedValueOnce(cartWith([cartItem()]));

    const res = await getQuote("?coupon=NOPE");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.quotes.COD.discount).toBe(0);
    expect(body.discounts.COD.source).toBeNull();
    expect(body.discounts.COD.couponError.reason).toBe("NOT_FOUND");
  });

  it("applies the first-order discount automatically to a new customer when it is switched on", async () => {
    mockAsAuthedUser();
    mockPrisma.cart.findUnique.mockResolvedValueOnce(cartWith([cartItem()]));
    mockPrisma.storeSettings.findUnique.mockResolvedValueOnce(FIRST_ORDER_ON);
    mockPrisma.order.count.mockResolvedValueOnce(0);

    const body = await (await getQuote("?state=Lagos")).json();

    expect(body.quotes.COD).toMatchObject({ discount: 2100, total: 20400 });
    expect(body.discounts.COD).toMatchObject({
      source: "first_order",
      label: "First order discount",
      amount: 2100,
    });
  });

  it("does not give the first-order discount to a returning customer", async () => {
    mockAsAuthedUser();
    mockPrisma.cart.findUnique.mockResolvedValueOnce(cartWith([cartItem()]));
    mockPrisma.storeSettings.findUnique.mockResolvedValueOnce(FIRST_ORDER_ON);
    mockPrisma.order.count.mockResolvedValueOnce(1);

    const body = await (await getQuote()).json();

    expect(body.quotes.COD.discount).toBe(0);
    expect(body.discounts.COD.source).toBeNull();
  });
});

describe("coupons when placing an order", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("charges the discounted total, snapshots the coupon on the order and records the redemption", async () => {
    mockAsAuthedUser();
    mockPrisma.cart.findUnique.mockResolvedValueOnce(cartWith([cartItem()]));
    mockPrisma.coupon.findUnique.mockResolvedValueOnce(aCoupon());
    mockTx.productVariant.updateMany.mockResolvedValueOnce({ count: 1 });
    mockTx.order.create.mockResolvedValueOnce(createdOrder({ discount: "2100", totalAmount: "20400" }));
    mockTx.coupon.findUnique.mockResolvedValueOnce(aCoupon());

    const res = await post({ ...validBody, couponCode: " save10 " });

    expect(res.status).toBe(201);
    expect(mockTx.order.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          discount: 2100,
          totalAmount: 20400,
          couponId: "c1",
          couponCode: "SAVE10",
          firstOrderDiscountApplied: false,
        }),
      })
    );
    expect(mockTx.$queryRaw).toHaveBeenCalled(); // coupon row locked before the limits are re-checked
    expect(mockTx.couponRedemption.create).toHaveBeenCalledWith({
      data: { couponId: "c1", userId: "u1", orderId: "o1" },
    });
  });

  it("refuses the order when the code does not work, instead of charging full price", async () => {
    mockAsAuthedUser();
    mockPrisma.cart.findUnique.mockResolvedValueOnce(cartWith([cartItem()]));
    mockPrisma.coupon.findUnique.mockResolvedValueOnce(
      aCoupon({ expiresAt: new Date(Date.now() - 1000) })
    );

    const res = await post({ ...validBody, couponCode: "SAVE10" });
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body).toMatchObject({ code: "COUPON_INVALID", reason: "EXPIRED" });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("rolls the order back with a 409 when the last use is taken between the quote and the order", async () => {
    mockAsAuthedUser();
    mockPrisma.cart.findUnique.mockResolvedValueOnce(cartWith([cartItem()]));
    // Looks usable when read before the transaction...
    mockPrisma.coupon.findUnique.mockResolvedValueOnce(aCoupon({ usageLimit: 1 }));
    mockTx.productVariant.updateMany.mockResolvedValueOnce({ count: 1 });
    mockTx.order.create.mockResolvedValueOnce(createdOrder());
    // ...but inside the transaction the one use is already gone.
    mockTx.coupon.findUnique.mockResolvedValueOnce(aCoupon({ usageLimit: 1 }));
    mockTx.couponRedemption.count.mockResolvedValueOnce(1);

    const res = await post({ ...validBody, couponCode: "SAVE10" });

    expect(res.status).toBe(409);
    expect((await res.json()).reason).toBe("USAGE_LIMIT");
    expect(mockTx.couponRedemption.create).not.toHaveBeenCalled();
  });

  it("uses the first-order discount without recording a coupon redemption", async () => {
    mockAsAuthedUser();
    mockPrisma.cart.findUnique.mockResolvedValueOnce(cartWith([cartItem()]));
    mockPrisma.storeSettings.findUnique.mockResolvedValueOnce(FIRST_ORDER_ON);
    mockPrisma.order.count.mockResolvedValueOnce(0);
    mockTx.productVariant.updateMany.mockResolvedValueOnce({ count: 1 });
    mockTx.order.create.mockResolvedValueOnce(createdOrder({ discount: "2100", totalAmount: "20400" }));

    const res = await post(validBody);

    expect(res.status).toBe(201);
    expect(mockTx.order.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          discount: 2100,
          couponId: null,
          couponCode: null,
          firstOrderDiscountApplied: true,
        }),
      })
    );
    expect(mockTx.couponRedemption.create).not.toHaveBeenCalled();
  });

  it("gives back the coupon uses of the customer's older unpaid card orders before cancelling them", async () => {
    mockAsAuthedUser();
    mockPrisma.cart.findUnique.mockResolvedValueOnce(cartWith([cartItem()]));
    mockTx.order.create.mockResolvedValueOnce(
      createdOrder({ paymentMethod: "CARD", totalAmount: "22950" })
    );
    mockTx.payment.create.mockImplementationOnce(async ({ data }: any) => ({ ...data }));

    const res = await post({ ...validBody, paymentMethod: "CARD", checkoutMode: "INLINE" });

    expect(res.status).toBe(201);
    expect(mockTx.couponRedemption.updateMany).toHaveBeenCalledWith({
      where: {
        userId: "u1",
        releasedAt: null,
        order: { paymentMethod: "CARD", status: "PENDING_PAYMENT" },
      },
      data: { releasedAt: expect.any(Date) },
    });
    // released while those orders are still pending, i.e. before they are cancelled
    expect(mockTx.couponRedemption.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      mockTx.order.updateMany.mock.invocationCallOrder[0]
    );
  });
});