import { Hono } from "hono";
import type { AppEnv } from "@/types/hono.js";
import { requireAdmin } from "@/middlewares/require-admin.js";
import { normalizeCouponCode } from "@/utils/discounts.js";
import {
  parseDate,
  parseWholeNumber,
  presentCoupon,
  validateDiscountRule,
  type ParseResult,
  type RuleType,
} from "@/utils/discount-admin.js";

const CODE_RE = /^[A-Z0-9][A-Z0-9_-]{2,31}$/;

// Only redemptions that still count (not given back by a cancelled order).
const LIVE_USES = { _count: { select: { redemptions: { where: { releasedAt: null } } } } } as const;

type CouponFields = {
  code: string;
  description: string | null;
  type: RuleType;
  value: number;
  maxDiscount: number | null;
  minSubtotal: number | null;
  startsAt: Date | null;
  expiresAt: Date | null;
  usageLimit: number | null;
  perUserLimit: number | null;
  firstOrderOnly: boolean;
  isActive: boolean;
};

type ExistingCoupon = {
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
};

const has = (b: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(b, key);

/**
 * Turns a request body into checked coupon fields. For a new coupon every field not sent falls
 * back to its default; for an edit, to what the coupon has now. The result is checked as a
 * whole, so changing only the type or only the expiry can't leave the coupon inconsistent.
 */
function parseCoupon(body: unknown, existing: ExistingCoupon | null): ParseResult<CouponFields> {
  if (!body || typeof body !== "object") return { error: "A JSON body is required" };
  const b = body as Record<string, unknown>;

  if (!existing) {
    for (const key of ["code", "type", "value"]) {
      if (!has(b, key)) return { error: `${key} is required` };
    }
  }

  // Code
  const rawCode = has(b, "code") ? b.code : existing?.code;
  const code = normalizeCouponCode(rawCode);
  if (!code || !CODE_RE.test(code)) {
    return {
      error: "code must be 3-32 characters: letters, numbers, dashes or underscores",
    };
  }

  // Description
  let description = existing?.description ?? null;
  if (has(b, "description")) {
    if (b.description === null || b.description === "") description = null;
    else if (typeof b.description === "string" && b.description.trim().length <= 200) {
      description = b.description.trim();
    } else {
      return { error: "description must be a string of at most 200 characters" };
    }
  }

  // Rule: type, value, cap and minimum are checked together
  const rule = validateDiscountRule({
    type: has(b, "type") ? b.type : existing?.type,
    value: has(b, "value") ? b.value : existing?.value,
    maxDiscount: has(b, "maxDiscount") ? b.maxDiscount : existing?.maxDiscount,
    minSubtotal: has(b, "minSubtotal") ? b.minSubtotal : existing?.minSubtotal,
  });
  if ("error" in rule) return rule;

  // Dates
  const startsAt = parseDate(has(b, "startsAt") ? b.startsAt : existing?.startsAt?.toISOString(), "startsAt");
  if ("error" in startsAt) return startsAt;
  const expiresAt = parseDate(has(b, "expiresAt") ? b.expiresAt : existing?.expiresAt?.toISOString(), "expiresAt");
  if ("error" in expiresAt) return expiresAt;
  if (startsAt.value && expiresAt.value && expiresAt.value <= startsAt.value) {
    return { error: "expiresAt must be after startsAt" };
  }

  // Limits. A missing perUserLimit on a new coupon means once per customer; an explicit null
  // means unlimited.
  const usageLimit = parseWholeNumber(
    has(b, "usageLimit") ? b.usageLimit : existing?.usageLimit,
    "usageLimit",
    1
  );
  if ("error" in usageLimit) return usageLimit;

  const perUserDefault = existing ? existing.perUserLimit : 1;
  const perUserLimit = parseWholeNumber(
    has(b, "perUserLimit") ? b.perUserLimit : perUserDefault,
    "perUserLimit",
    1
  );
  if ("error" in perUserLimit) return perUserLimit;

  // Flags
  for (const key of ["firstOrderOnly", "isActive"]) {
    if (has(b, key) && typeof b[key] !== "boolean") return { error: `${key} must be true or false` };
  }
  const firstOrderOnly = has(b, "firstOrderOnly") ? (b.firstOrderOnly as boolean) : (existing?.firstOrderOnly ?? false);
  const isActive = has(b, "isActive") ? (b.isActive as boolean) : (existing?.isActive ?? true);

  return {
    value: {
      code,
      description,
      ...rule.value,
      startsAt: startsAt.value,
      expiresAt: expiresAt.value,
      usageLimit: usageLimit.value,
      perUserLimit: perUserLimit.value,
      firstOrderOnly,
      isActive,
    },
  };
}

export const adminCoupons = new Hono<AppEnv>()
  // Every coupon, newest first, with how many times each has been used.
  .get("/", requireAdmin, async (c) => {
    const prisma = c.get("prisma");
    const now = new Date();

    const coupons = await prisma.coupon.findMany({
      orderBy: { createdAt: "desc" },
      include: LIVE_USES,
    });

    return c.json(coupons.map((coupon) => presentCoupon(coupon, coupon._count.redemptions, now)));
  })

  // One coupon with who used it recently.
  .get("/:id", requireAdmin, async (c) => {
    const prisma = c.get("prisma");
    const id = c.req.param("id");

    const coupon = await prisma.coupon.findUnique({
      where: { id },
      include: {
        ...LIVE_USES,
        redemptions: {
          orderBy: { createdAt: "desc" },
          take: 20,
          include: {
            user: { select: { id: true, email: true } },
            order: {
              select: { id: true, orderNumber: true, status: true, discount: true, totalAmount: true },
            },
          },
        },
      },
    });

    if (!coupon) return c.json({ error: "Coupon not found" }, 404);

    return c.json({
      ...presentCoupon(coupon, coupon._count.redemptions),
      recentRedemptions: coupon.redemptions.map((r) => ({
        id: r.id,
        createdAt: r.createdAt,
        releasedAt: r.releasedAt,
        user: r.user,
        order: {
          id: r.order.id,
          orderNumber: r.order.orderNumber,
          status: r.order.status,
          discount: Number(r.order.discount),
          totalAmount: Number(r.order.totalAmount),
        },
      })),
    });
  })

  .post("/", requireAdmin, async (c) => {
    const prisma = c.get("prisma");

    const parsed = parseCoupon(await c.req.json().catch(() => null), null);
    if ("error" in parsed) return c.json({ error: parsed.error }, 400);

    try {
      const created = await prisma.coupon.create({ data: parsed.value, include: LIVE_USES });
      return c.json(presentCoupon(created, created._count.redemptions), 201);
    } catch (err: any) {
      if (err?.code === "P2002") {
        return c.json({ error: "A coupon with this code already exists" }, 409);
      }
      throw err;
    }
  })

  // Partial edit. Usage already recorded is untouched, so lowering a limit below what has been
  // used simply makes the coupon "used up".
  .patch("/:id", requireAdmin, async (c) => {
    const prisma = c.get("prisma");
    const id = c.req.param("id");

    const existing = await prisma.coupon.findUnique({ where: { id } });
    if (!existing) return c.json({ error: "Coupon not found" }, 404);

    const parsed = parseCoupon(await c.req.json().catch(() => null), existing);
    if ("error" in parsed) return c.json({ error: parsed.error }, 400);

    try {
      const updated = await prisma.coupon.update({
        where: { id },
        data: parsed.value,
        include: LIVE_USES,
      });
      return c.json(presentCoupon(updated, updated._count.redemptions));
    } catch (err: any) {
      if (err?.code === "P2002") {
        return c.json({ error: "A coupon with this code already exists" }, 409);
      }
      if (err?.code === "P2025") {
        return c.json({ error: "Coupon not found" }, 404);
      }
      throw err;
    }
  })

  // A coupon that has been used keeps its history: orders show its code and the usage counts
  // depend on it, so it can only be switched off, not deleted.
  .delete("/:id", requireAdmin, async (c) => {
    const prisma = c.get("prisma");
    const id = c.req.param("id");

    const coupon = await prisma.coupon.findUnique({
      where: { id },
      include: { _count: { select: { redemptions: true } } },
    });
    if (!coupon) return c.json({ error: "Coupon not found" }, 404);

    if (coupon._count.redemptions > 0) {
      return c.json(
        { error: "This coupon has been used on orders. Switch it off instead of deleting it." },
        409
      );
    }

    await prisma.coupon.delete({ where: { id } });
    return c.json({ success: true });
  });