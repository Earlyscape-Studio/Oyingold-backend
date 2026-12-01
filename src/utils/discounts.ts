// Coupons and the automatic first-order discount.
//
// Loading is separate from deciding: prepareDiscountContext() does the database reads once,
// then evaluateCoupon() / resolveDiscount() are plain functions, so the rules are easy to test
// and a quote can price both payment methods without reading the database twice.
//
// One discount applies per order: a typed coupon OR the first-order discount, whichever
// saves the customer more. They never stack.

import type { Prisma, PrismaClient } from "@/generated/prisma/client.js";
import {
  calculateDiscountKobo,
  toKobo,
  type DiscountRule,
  type PaymentMethod,
} from "@/utils/pricing.js";

export type CouponFailureReason =
  | "NOT_FOUND"
  | "NOT_STARTED"
  | "EXPIRED"
  | "MIN_SUBTOTAL"
  | "FIRST_ORDER_ONLY"
  | "USAGE_LIMIT"
  | "USER_LIMIT";

export type CouponFailure = { reason: CouponFailureReason; message: string };

export type DiscountSource = "coupon" | "first_order" | null;

// What the storefront needs to show: which discount applied (if any) and why a typed code didn't.
export type DiscountInfo = {
  source: DiscountSource;
  couponCode: string | null; // the code that was applied, when source is "coupon"
  label: string | null; // e.g. "WELCOME10" or "First order discount"
  amount: number; // naira
  // Set when the customer typed a code that was not applied.
  couponError: CouponFailure | null;
};

type CouponRow = {
  id: string;
  code: string;
  type: "PERCENT" | "FIXED";
  value: unknown;
  maxDiscount: unknown;
  minSubtotal: unknown;
  startsAt: Date | null;
  expiresAt: Date | null;
  usageLimit: number | null;
  perUserLimit: number | null;
  firstOrderOnly: boolean;
  isActive: boolean;
};

export type CouponContext = {
  coupon: CouponRow;
  // Live redemptions (not released) across everyone, and for this customer.
  totalUsed: number;
  userUsed: number;
  // This customer's live redemptions on unpaid card orders. Placing a new card order cancels
  // those orders (and releases them), so they don't count against a card checkout.
  userUnpaidCardUsed: number;
};

export type StoreSettingsRow = {
  firstOrderDiscountEnabled: boolean;
  firstOrderDiscountType: "PERCENT" | "FIXED";
  firstOrderDiscountValue: unknown;
  firstOrderDiscountMax: unknown;
  firstOrderDiscountMinSubtotal: unknown;
};

export type DiscountContext = {
  settings: StoreSettingsRow;
  isFirstOrder: boolean;
  // The code the customer typed (normalised); null if none.
  couponCode: string | null;
  // Null when no code was typed or no coupon with that code exists.
  coupon: CouponContext | null;
};

// Used when the settings row hasn't been created yet: the first-order discount is off.
const DEFAULT_SETTINGS: StoreSettingsRow = {
  firstOrderDiscountEnabled: false,
  firstOrderDiscountType: "PERCENT",
  firstOrderDiscountValue: 10,
  firstOrderDiscountMax: null,
  firstOrderDiscountMinSubtotal: null,
};

export function normalizeCouponCode(code: unknown): string | null {
  if (typeof code !== "string") return null;
  const trimmed = code.trim().toUpperCase();
  return trimmed.length > 0 ? trimmed : null;
}

function naira(kobo: number): string {
  return `₦${(kobo / 100).toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
}

// Orders that make a customer "not new": paid or confirmed ones, plus COD orders waiting for
// an admin to confirm them. Unpaid card orders and cancelled orders don't count.
async function hasEarlierOrder(prisma: PrismaClient, userId: string): Promise<boolean> {
  const count = await prisma.order.count({
    where: {
      userId,
      OR: [
        { status: { in: ["UNFULFILLED", "PROCESSING", "SHIPPED", "DELIVERED"] } },
        { status: "PENDING_PAYMENT", paymentMethod: "COD" },
      ],
    },
  });
  return count > 0;
}

export async function prepareDiscountContext(
  prisma: PrismaClient,
  input: { userId: string; couponCode?: unknown }
): Promise<DiscountContext> {
  const couponCode = normalizeCouponCode(input.couponCode);

  const [settings, earlier, coupon] = await Promise.all([
    prisma.storeSettings.findUnique({ where: { id: "default" } }),
    hasEarlierOrder(prisma, input.userId),
    couponCode ? prisma.coupon.findUnique({ where: { code: couponCode } }) : null,
  ]);

  let couponContext: CouponContext | null = null;
  if (coupon) {
    const live = { couponId: coupon.id, releasedAt: null };
    const [totalUsed, userUsed, userUnpaidCardUsed] = await Promise.all([
      prisma.couponRedemption.count({ where: live }),
      prisma.couponRedemption.count({ where: { ...live, userId: input.userId } }),
      prisma.couponRedemption.count({
        where: {
          ...live,
          userId: input.userId,
          order: { paymentMethod: "CARD", status: "PENDING_PAYMENT" },
        },
      }),
    ]);
    couponContext = { coupon, totalUsed, userUsed, userUnpaidCardUsed };
  }

  return {
    settings: settings ?? DEFAULT_SETTINGS,
    isFirstOrder: !earlier,
    couponCode,
    coupon: couponContext,
  };
}

function fail(reason: CouponFailureReason, message: string): { ok: false; failure: CouponFailure } {
  return { ok: false, failure: { reason, message } };
}

/**
 * Whether the typed coupon can be used for this order, and how much it takes off.
 * Pure: everything it needs is in the context. "Doesn't exist" and "switched off" give the
 * same answer, so a customer can't probe for codes that exist but are disabled.
 */
export function evaluateCoupon(
  ctx: CouponContext | null,
  opts: {
    subtotalKobo: number;
    paymentMethod: PaymentMethod;
    isFirstOrder: boolean;
    now?: Date;
  }
): { ok: true; discountKobo: number; couponId: string; code: string } | { ok: false; failure: CouponFailure } {
  const now = opts.now ?? new Date();

  if (!ctx || !ctx.coupon.isActive) {
    return fail("NOT_FOUND", "That coupon code isn't valid.");
  }
  const { coupon } = ctx;

  if (coupon.startsAt && coupon.startsAt > now) {
    return fail("NOT_STARTED", "That coupon isn't active yet.");
  }
  if (coupon.expiresAt && coupon.expiresAt <= now) {
    return fail("EXPIRED", "That coupon has expired.");
  }

  if (coupon.firstOrderOnly && !opts.isFirstOrder) {
    return fail("FIRST_ORDER_ONLY", "That coupon is only for a first order.");
  }

  const minKobo = coupon.minSubtotal == null ? 0 : toKobo(coupon.minSubtotal);
  if (minKobo > 0 && opts.subtotalKobo < minKobo) {
    return fail(
      "MIN_SUBTOTAL",
      `Spend at least ${naira(minKobo)} to use this coupon (you're ${naira(minKobo - opts.subtotalKobo)} short).`
    );
  }

  const unpaidCard = opts.paymentMethod === "CARD" ? ctx.userUnpaidCardUsed : 0;

  if (coupon.usageLimit != null && ctx.totalUsed - unpaidCard >= coupon.usageLimit) {
    return fail("USAGE_LIMIT", "That coupon has been fully redeemed.");
  }
  if (coupon.perUserLimit != null && ctx.userUsed - unpaidCard >= coupon.perUserLimit) {
    return fail("USER_LIMIT", "You've already used that coupon.");
  }

  const rule: DiscountRule = {
    type: coupon.type,
    value: Number(coupon.value),
    maxDiscount: coupon.maxDiscount == null ? null : Number(coupon.maxDiscount),
  };

  return {
    ok: true,
    discountKobo: calculateDiscountKobo(rule, opts.subtotalKobo),
    couponId: coupon.id,
    code: coupon.code,
  };
}

function firstOrderDiscountKobo(
  settings: StoreSettingsRow,
  isFirstOrder: boolean,
  subtotalKobo: number
): number {
  if (!settings.firstOrderDiscountEnabled || !isFirstOrder) return 0;

  const minKobo =
    settings.firstOrderDiscountMinSubtotal == null
      ? 0
      : toKobo(settings.firstOrderDiscountMinSubtotal);
  if (minKobo > 0 && subtotalKobo < minKobo) return 0;

  return calculateDiscountKobo(
    {
      type: settings.firstOrderDiscountType,
      value: Number(settings.firstOrderDiscountValue),
      maxDiscount:
        settings.firstOrderDiscountMax == null ? null : Number(settings.firstOrderDiscountMax),
    },
    subtotalKobo
  );
}

export type ResolvedDiscount = {
  discountKobo: number;
  source: DiscountSource;
  couponId: string | null;
  couponCode: string | null;
  firstOrderApplied: boolean;
  // Why the typed code wasn't used, if there was one and it failed.
  couponError: CouponFailure | null;
  info: DiscountInfo;
};

/**
 * Picks the discount for one order. A valid coupon and the first-order discount are compared
 * and the bigger one wins; on a tie the first-order discount is used, so the coupon isn't
 * spent for nothing. A typed code that fails is reported in couponError either way.
 */
export function resolveDiscount(
  ctx: DiscountContext,
  opts: { subtotalKobo: number; paymentMethod: PaymentMethod; now?: Date }
): ResolvedDiscount {
  const firstKobo = firstOrderDiscountKobo(ctx.settings, ctx.isFirstOrder, opts.subtotalKobo);

  let couponError: CouponFailure | null = null;
  let couponResult: Extract<ReturnType<typeof evaluateCoupon>, { ok: true }> | null = null;

  if (ctx.couponCode) {
    const result = evaluateCoupon(ctx.coupon, {
      subtotalKobo: opts.subtotalKobo,
      paymentMethod: opts.paymentMethod,
      isFirstOrder: ctx.isFirstOrder,
      now: opts.now,
    });
    if (result.ok) couponResult = result;
    else couponError = result.failure;
  }

  const useCoupon = couponResult !== null && couponResult.discountKobo > firstKobo;
  const useFirstOrder = !useCoupon && firstKobo > 0;

  const discountKobo = useCoupon ? couponResult!.discountKobo : useFirstOrder ? firstKobo : 0;
  const source: DiscountSource = useCoupon ? "coupon" : useFirstOrder ? "first_order" : null;
  const couponCode = useCoupon ? couponResult!.code : null;

  return {
    discountKobo,
    source,
    couponId: useCoupon ? couponResult!.couponId : null,
    couponCode,
    firstOrderApplied: useFirstOrder,
    couponError,
    info: {
      source,
      couponCode,
      label: useCoupon ? couponCode : useFirstOrder ? "First order discount" : null,
      amount: discountKobo / 100,
      couponError,
    },
  };
}

// ---------------------------------------------------------------------------
// Inside a checkout transaction
// ---------------------------------------------------------------------------

type Tx = Prisma.TransactionClient;

// Thrown inside the order transaction when the coupon ran out between the quote and the order.
// It rolls the whole order back.
export class CouponUnavailableError extends Error {
  constructor(
    public reason: CouponFailureReason,
    message: string
  ) {
    super(message);
  }
}

/**
 * Records that this order used the coupon, re-checking the limits under a row lock so two
 * orders placed at the same moment can't both take the last use. Call it after the order is
 * created and, for card orders, after the customer's older unpaid card orders were released.
 */
export async function redeemCoupon(
  tx: Tx,
  input: { couponId: string; userId: string; orderId: string }
): Promise<void> {
  // Serialises concurrent redemptions of the same coupon until this transaction ends.
  await tx.$queryRaw`SELECT "id" FROM "Coupon" WHERE "id" = ${input.couponId} FOR UPDATE`;

  const coupon = await tx.coupon.findUnique({ where: { id: input.couponId } });
  if (!coupon || !coupon.isActive) {
    throw new CouponUnavailableError("NOT_FOUND", "That coupon code isn't valid.");
  }

  const live = { couponId: coupon.id, releasedAt: null };

  if (coupon.usageLimit != null) {
    const total = await tx.couponRedemption.count({ where: live });
    if (total >= coupon.usageLimit) {
      throw new CouponUnavailableError("USAGE_LIMIT", "That coupon has been fully redeemed.");
    }
  }

  if (coupon.perUserLimit != null) {
    const mine = await tx.couponRedemption.count({ where: { ...live, userId: input.userId } });
    if (mine >= coupon.perUserLimit) {
      throw new CouponUnavailableError("USER_LIMIT", "You've already used that coupon.");
    }
  }

  await tx.couponRedemption.create({
    data: { couponId: input.couponId, userId: input.userId, orderId: input.orderId },
  });
}

/**
 * Gives back the coupon use of one order that is being cancelled. Safe to call for orders
 * that never used a coupon, and safe to call twice.
 */
export async function releaseRedemptionForOrder(tx: Tx, orderId: string): Promise<void> {
  await tx.couponRedemption.updateMany({
    where: { orderId, releasedAt: null },
    data: { releasedAt: new Date() },
  });
}

/**
 * Gives back the coupon uses of a customer's unpaid card orders. Run it just before those
 * orders are cancelled, because it finds them by their still-pending status.
 */
export async function releaseUnpaidCardRedemptions(tx: Tx, userId: string): Promise<void> {
  await tx.couponRedemption.updateMany({
    where: {
      userId,
      releasedAt: null,
      order: { paymentMethod: "CARD", status: "PENDING_PAYMENT" },
    },
    data: { releasedAt: new Date() },
  });
}