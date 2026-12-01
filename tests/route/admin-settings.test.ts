import { describe, it, expect, vi, beforeEach } from "vitest";
import { adminSettings } from "@/routes/admin-settings.js";
import { withMocks } from "../utils/with-mocks.js";

const mockPrisma = {
  user: { findUnique: vi.fn() },
  storeSettings: { findUnique: vi.fn(), upsert: vi.fn() },
};
const mockSupabase = { auth: { getUser: vi.fn() } };

function mockAsAdmin() {
  mockSupabase.auth.getUser.mockResolvedValueOnce({
    data: { user: { id: "admin-id", email: "admin@example.com" } },
    error: null,
  } as any);
  mockPrisma.user.findUnique.mockResolvedValueOnce({ id: "u2", supabaseId: "admin-id", role: "ADMIN" });
}

function call(path: string, init: RequestInit & { json?: unknown } = {}) {
  const { json, ...rest } = init;
  return withMocks(adminSettings, { prisma: mockPrisma, supabase: mockSupabase }).request(path, {
    ...rest,
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer fake-token",
    },
  });
}

const saved = {
  id: "default",
  firstOrderDiscountEnabled: true,
  firstOrderDiscountType: "PERCENT",
  firstOrderDiscountValue: "15",
  firstOrderDiscountMax: "3000",
  firstOrderDiscountMinSubtotal: null,
  updatedAt: new Date("2026-12-01"),
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("GET /admin/settings/first-order-discount", () => {
  it("returns the saved setting as numbers", async () => {
    mockAsAdmin();
    mockPrisma.storeSettings.findUnique.mockResolvedValueOnce(saved);

    const body = await (await call("/first-order-discount")).json();

    expect(body).toMatchObject({ enabled: true, type: "PERCENT", value: 15, maxDiscount: 3000, minSubtotal: null });
  });

  it("returns the switched-off 10% default before anyone has saved it", async () => {
    mockAsAdmin();
    mockPrisma.storeSettings.findUnique.mockResolvedValueOnce(null);

    const body = await (await call("/first-order-discount")).json();

    expect(body).toMatchObject({ enabled: false, type: "PERCENT", value: 10 });
  });
});

describe("PUT /admin/settings/first-order-discount", () => {
  it("saves the whole setting so the client can change the amount at any time", async () => {
    mockAsAdmin();
    mockPrisma.storeSettings.upsert.mockResolvedValueOnce(saved);

    const res = await call("/first-order-discount", {
      method: "PUT",
      json: { enabled: true, type: "PERCENT", value: 15, maxDiscount: 3000 },
    });

    expect(res.status).toBe(200);
    expect(mockPrisma.storeSettings.upsert).toHaveBeenCalledWith({
      where: { id: "default" },
      update: {
        firstOrderDiscountEnabled: true,
        firstOrderDiscountType: "PERCENT",
        firstOrderDiscountValue: 15,
        firstOrderDiscountMax: 3000,
        firstOrderDiscountMinSubtotal: null,
      },
      create: expect.objectContaining({ id: "default", firstOrderDiscountValue: 15 }),
    });
    expect((await res.json()).value).toBe(15);
  });

  it("can be switched off while keeping the amount", async () => {
    mockAsAdmin();
    mockPrisma.storeSettings.upsert.mockResolvedValueOnce({ ...saved, firstOrderDiscountEnabled: false });

    await call("/first-order-discount", {
      method: "PUT",
      json: { enabled: false, type: "PERCENT", value: 15 },
    });

    expect(mockPrisma.storeSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ firstOrderDiscountEnabled: false, firstOrderDiscountValue: 15 }),
      })
    );
  });

  it.each([
    ["enabled missing", { type: "PERCENT", value: 10 }],
    ["enabled not a boolean", { enabled: "yes", type: "PERCENT", value: 10 }],
    ["a percentage over 100", { enabled: true, type: "PERCENT", value: 120 }],
    ["a zero value", { enabled: true, type: "FIXED", value: 0 }],
    ["an unknown type", { enabled: true, type: "HALF", value: 10 }],
  ])("rejects %s", async (_label, json) => {
    mockAsAdmin();
    const res = await call("/first-order-discount", { method: "PUT", json });
    expect(res.status).toBe(400);
    expect(mockPrisma.storeSettings.upsert).not.toHaveBeenCalled();
  });
});