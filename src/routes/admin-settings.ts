import { Hono } from "hono";
import type { AppEnv } from "@/types/hono.js";
import { requireAdmin } from "@/middlewares/require-admin.js";
import { validateDiscountRule } from "@/utils/discount-admin.js";

// What the settings row holds before anyone has saved it. Matches the column defaults:
// the first-order discount starts switched off, with a 10% preset.
const DEFAULTS = {
  firstOrderDiscountEnabled: false,
  firstOrderDiscountType: "PERCENT" as const,
  firstOrderDiscountValue: 10,
  firstOrderDiscountMax: null,
  firstOrderDiscountMinSubtotal: null,
};

type SettingsRow = {
  firstOrderDiscountEnabled: boolean;
  firstOrderDiscountType: "PERCENT" | "FIXED";
  firstOrderDiscountValue: unknown;
  firstOrderDiscountMax: unknown;
  firstOrderDiscountMinSubtotal: unknown;
  updatedAt?: Date;
};

const num = (v: unknown) => (v == null ? null : Number(v));

function presentFirstOrderDiscount(row: SettingsRow) {
  return {
    enabled: row.firstOrderDiscountEnabled,
    type: row.firstOrderDiscountType,
    value: Number(row.firstOrderDiscountValue),
    maxDiscount: num(row.firstOrderDiscountMax),
    minSubtotal: num(row.firstOrderDiscountMinSubtotal),
    updatedAt: row.updatedAt ?? null,
  };
}

export const adminSettings = new Hono<AppEnv>()
  .get("/first-order-discount", requireAdmin, async (c) => {
    const prisma = c.get("prisma");
    const row = await prisma.storeSettings.findUnique({ where: { id: "default" } });
    return c.json(presentFirstOrderDiscount(row ?? DEFAULTS));
  })

  // The form saves the whole setting at once, so the client can raise or lower the discount,
  // add a cap or a minimum, or switch it off. It applies to orders placed from then on.
  .put("/first-order-discount", requireAdmin, async (c) => {
    const prisma = c.get("prisma");

    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ error: "A JSON body is required" }, 400);
    }
    const b = body as Record<string, unknown>;

    if (typeof b.enabled !== "boolean") {
      return c.json({ error: "enabled must be true or false" }, 400);
    }

    const rule = validateDiscountRule({
      type: b.type,
      value: b.value,
      maxDiscount: b.maxDiscount,
      minSubtotal: b.minSubtotal,
    });
    if ("error" in rule) return c.json({ error: rule.error }, 400);

    const data = {
      firstOrderDiscountEnabled: b.enabled,
      firstOrderDiscountType: rule.value.type,
      firstOrderDiscountValue: rule.value.value,
      firstOrderDiscountMax: rule.value.maxDiscount,
      firstOrderDiscountMinSubtotal: rule.value.minSubtotal,
    };

    const saved = await prisma.storeSettings.upsert({
      where: { id: "default" },
      update: data,
      create: { id: "default", ...data },
    });

    return c.json(presentFirstOrderDiscount(saved));
  });