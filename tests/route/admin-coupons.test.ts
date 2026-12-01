import { describe, it, expect, vi, beforeEach } from "vitest";
import { adminCoupons } from "@/routes/admin-coupons.js";
import { withMocks } from "../utils/with-mocks.js";

const mockPrisma = {
  user: { findUnique: vi.fn() },
  coupon: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
};
const mockSupabase = { auth: { getUser: vi.fn() } };

function mockAsAdmin() {
  mockSupabase.auth.getUser.mockResolvedValueOnce({
    data: { user: { id: "admin-id", email: "admin@example.com" } },
    error: null,
  } as any);
  mockPrisma.user.findUnique.mockResolvedValueOnce({ id: "u2", supabaseId: "admin-id", role: "ADMIN" });
}

function mockAsCustomer() {
  mockSupabase.auth.getUser.mockResolvedValueOnce({
    data: { user: { id: "cust-id", email: "c@example.com" } },
    error: null,
  } as any);
  mockPrisma.user.findUnique.mockResolvedValueOnce({ id: "u1", supabaseId: "cust-id", role: "CUSTOMER" });
}

function call(path: string, init: RequestInit & { json?: unknown } = {}) {
  const { json, ...rest } = init;
  return withMocks(adminCoupons, { prisma: mockPrisma, supabase: mockSupabase }).request(path, {
    ...rest,
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer fake-token",
      ...(rest.headers ?? {}),
    },
  });
}

function row(overrides: any = {}) {
  return {
    id: "c1",
    code: "SAVE10",
    description: null,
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
    createdAt: new Date("2026-11-01"),
    updatedAt: new Date("2026-11-01"),
    _count: { redemptions: 0 },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("admin coupons: access", () => {
  it("is for admins only", async () => {
    mockAsCustomer();
    const res = await call("/");
    expect(res.status).toBe(403);
    expect(mockPrisma.coupon.findMany).not.toHaveBeenCalled();
  });
});

describe("GET /admin/coupons", () => {
  it("lists coupons with live usage and a status", async () => {
    mockAsAdmin();
    mockPrisma.coupon.findMany.mockResolvedValueOnce([
      row({ _count: { redemptions: 4 }, usageLimit: 4 }),
      row({ id: "c2", code: "OFF", isActive: false }),
    ]);

    const res = await call("/");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(mockPrisma.coupon.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: { createdAt: "desc" },
        include: { _count: { select: { redemptions: { where: { releasedAt: null } } } } },
      })
    );
    expect(body[0]).toMatchObject({ code: "SAVE10", value: 10, timesUsed: 4, status: "used_up" });
    expect(body[1]).toMatchObject({ code: "OFF", status: "disabled" });
  });
});

describe("GET /admin/coupons/:id", () => {
  it("returns the coupon with its recent redemptions", async () => {
    mockAsAdmin();
    mockPrisma.coupon.findUnique.mockResolvedValueOnce(
      row({
        _count: { redemptions: 1 },
        redemptions: [
          {
            id: "r1",
            createdAt: new Date("2026-11-20"),
            releasedAt: null,
            user: { id: "u1", email: "ada@example.com" },
            order: { id: "o1", orderNumber: 42, status: "UNFULFILLED", discount: "2100", totalAmount: "20400" },
          },
        ],
      })
    );

    const body = await (await call("/c1")).json();

    expect(body.timesUsed).toBe(1);
    expect(body.recentRedemptions[0]).toMatchObject({
      user: { email: "ada@example.com" },
      order: { orderNumber: 42, discount: 2100, totalAmount: 20400 },
    });
  });

  it("404s for an unknown coupon", async () => {
    mockAsAdmin();
    mockPrisma.coupon.findUnique.mockResolvedValueOnce(null);
    expect((await call("/nope")).status).toBe(404);
  });
});

describe("POST /admin/coupons", () => {
  const valid = { code: "welcome10", type: "PERCENT", value: 10 };

  it("creates a coupon: code upper-cased, once per customer by default, switched on", async () => {
    mockAsAdmin();
    mockPrisma.coupon.create.mockResolvedValueOnce(row({ code: "WELCOME10" }));

    const res = await call("/", { method: "POST", json: valid });

    expect(res.status).toBe(201);
    expect(mockPrisma.coupon.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          code: "WELCOME10",
          type: "PERCENT",
          value: 10,
          perUserLimit: 1,
          usageLimit: null,
          firstOrderOnly: false,
          isActive: true,
        }),
      })
    );
  });

  it("lets an explicit null mean unlimited uses per customer", async () => {
    mockAsAdmin();
    mockPrisma.coupon.create.mockResolvedValueOnce(row());
    await call("/", { method: "POST", json: { ...valid, perUserLimit: null } });
    expect(mockPrisma.coupon.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ perUserLimit: null }) })
    );
  });

  it.each([
    ["a missing code", { type: "PERCENT", value: 10 }],
    ["a bad code", { ...valid, code: "no spaces!" }],
    ["a short code", { ...valid, code: "AB" }],
    ["a percentage over 100", { ...valid, value: 150 }],
    ["an unknown type", { ...valid, type: "FREE" }],
    ["an expiry before the start", { ...valid, startsAt: "2026-12-10T00:00:00Z", expiresAt: "2026-12-01T00:00:00Z" }],
    ["a fractional usage limit", { ...valid, usageLimit: 2.5 }],
    ["a non-boolean flag", { ...valid, firstOrderOnly: "yes" }],
  ])("rejects %s", async (_label, json) => {
    mockAsAdmin();
    const res = await call("/", { method: "POST", json });
    expect(res.status).toBe(400);
    expect(mockPrisma.coupon.create).not.toHaveBeenCalled();
  });

  it("returns 409 when the code already exists", async () => {
    mockAsAdmin();
    mockPrisma.coupon.create.mockRejectedValueOnce({ code: "P2002" });
    const res = await call("/", { method: "POST", json: valid });
    expect(res.status).toBe(409);
  });
});

describe("PATCH /admin/coupons/:id", () => {
  it("changes only what was sent and keeps the rest", async () => {
    mockAsAdmin();
    mockPrisma.coupon.findUnique.mockResolvedValueOnce(
      row({ usageLimit: 50, maxDiscount: "5000" })
    );
    mockPrisma.coupon.update.mockResolvedValueOnce(row({ isActive: false }));

    const res = await call("/c1", { method: "PATCH", json: { isActive: false } });

    expect(res.status).toBe(200);
    expect(mockPrisma.coupon.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "c1" },
        data: expect.objectContaining({
          code: "SAVE10",
          type: "PERCENT",
          value: 10,
          maxDiscount: 5000,
          usageLimit: 50,
          perUserLimit: 1,
          isActive: false,
        }),
      })
    );
  });

  it("checks the result as a whole: switching to a fixed amount drops the old cap", async () => {
    mockAsAdmin();
    mockPrisma.coupon.findUnique.mockResolvedValueOnce(row({ maxDiscount: "5000" }));
    mockPrisma.coupon.update.mockResolvedValueOnce(row({ type: "FIXED", value: "2000" }));

    await call("/c1", { method: "PATCH", json: { type: "FIXED", value: 2000 } });

    expect(mockPrisma.coupon.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ type: "FIXED", value: 2000, maxDiscount: null }),
      })
    );
  });

  it("refuses an edit that would make the coupon inconsistent", async () => {
    mockAsAdmin();
    mockPrisma.coupon.findUnique.mockResolvedValueOnce(
      row({ startsAt: new Date("2026-12-10T00:00:00Z") })
    );
    const res = await call("/c1", { method: "PATCH", json: { expiresAt: "2026-12-01T00:00:00Z" } });
    expect(res.status).toBe(400);
    expect(mockPrisma.coupon.update).not.toHaveBeenCalled();
  });

  it("404s for an unknown coupon and 409s on a clashing code", async () => {
    mockAsAdmin();
    mockPrisma.coupon.findUnique.mockResolvedValueOnce(null);
    expect((await call("/nope", { method: "PATCH", json: { isActive: false } })).status).toBe(404);

    mockAsAdmin();
    mockPrisma.coupon.findUnique.mockResolvedValueOnce(row());
    mockPrisma.coupon.update.mockRejectedValueOnce({ code: "P2002" });
    expect((await call("/c1", { method: "PATCH", json: { code: "TAKEN" } })).status).toBe(409);
  });
});

describe("DELETE /admin/coupons/:id", () => {
  it("deletes a coupon that was never used", async () => {
    mockAsAdmin();
    mockPrisma.coupon.findUnique.mockResolvedValueOnce({ id: "c1", _count: { redemptions: 0 } });
    const res = await call("/c1", { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(mockPrisma.coupon.delete).toHaveBeenCalledWith({ where: { id: "c1" } });
  });

  it("refuses to delete a coupon that has been used, so its history stays", async () => {
    mockAsAdmin();
    mockPrisma.coupon.findUnique.mockResolvedValueOnce({ id: "c1", _count: { redemptions: 3 } });
    const res = await call("/c1", { method: "DELETE" });
    expect(res.status).toBe(409);
    expect(mockPrisma.coupon.delete).not.toHaveBeenCalled();
  });

  it("404s for an unknown coupon", async () => {
    mockAsAdmin();
    mockPrisma.coupon.findUnique.mockResolvedValueOnce(null);
    expect((await call("/nope", { method: "DELETE" })).status).toBe(404);
  });
});