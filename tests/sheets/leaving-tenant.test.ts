import { describe, expect, it } from "vitest";
import { AppError } from "@/lib/errors";
import { getSettings, type SheetsContext } from "@/lib/sheets/service";
import { getPortionTenants, moveOutTenancy, saveTenancy } from "@/lib/sheets/tenancy-service";
import { readTenancies } from "@/lib/sheets/tenants-store";
import { FakeGateway } from "../support/fake-gateway";
import { baseSchedule, TOTAL_HEADER } from "../support/fixtures";

// A tenant whose Move-out date is still to come (India's day) is still the current tenant, with the date shown, and is a past
// tenant only from that day. The row is the same one in the Tenants tab throughout: only what the page calls it changes.

const FIELDS = { phone: "98765 43210", moveIn: "2026-01-15", agreementEnd: "2027-01-14", advance: 20000, advanceDate: "2026-01-10", notes: "" };
const BEFORE = new Date("2026-10-05T04:30:00Z");
const OPTIONS = { now: BEFORE, updatedBy: "owner@example.com" };

async function leaving(moveOut: string) {
  const fake = new FakeGateway({ Schedule: baseSchedule() });
  const ctx: SheetsContext = { gateway: fake, scheduleTab: "Schedule", totalHeader: TOTAL_HEADER };
  await getSettings(ctx);
  const { tenancy } = await saveTenancy(ctx, { portionId: "p1", tenant: "Asha", fields: FIELDS }, OPTIONS);
  const out = await moveOutTenancy(ctx, { id: tenancy.id, expectedUpdatedAt: tenancy.updatedAt, moveOut }, { ...OPTIONS, now: new Date("2026-10-06T04:30:00Z") });
  return { fake, ctx, tenancy: out.tenancy };
}

describe("a Move-out date in the future", () => {
  it("keeps the tenant as the current tenant, with the date, and out of the past tenants, until the day", async () => {
    const { ctx, tenancy } = await leaving("2027-03-15");
    for (const now of [new Date("2026-10-06T04:30:00Z"), new Date("2027-03-14T06:00:00Z"), new Date("2027-03-14T18:29:00Z")]) {
      const data = await getPortionTenants(ctx, "p1", { now });
      expect(data.current?.id, now.toISOString()).toBe(tenancy.id);
      expect(data.current?.moveOut).toBe("2027-03-15");
      expect(data.mismatched).toBeNull();
      expect(data.past).toEqual([]);
    }
  });

  it("makes the tenant a past tenant from the day itself, India's day: 18:30 UTC on the 14th is already the 15th", async () => {
    const { ctx, tenancy } = await leaving("2027-03-15");
    for (const now of [new Date("2027-03-14T18:30:00Z"), new Date("2027-03-15T06:00:00Z"), new Date("2027-04-01T06:00:00Z")]) {
      const data = await getPortionTenants(ctx, "p1", { now });
      expect(data.current, now.toISOString()).toBeNull();
      expect(data.past.map((t) => t.id)).toEqual([tenancy.id]);
    }
  });

  it("leaves the vacancy as it is: vacant from the first month on or after the date, whatever today is", async () => {
    const { ctx } = await leaving("2027-03-15");
    const early = await getPortionTenants(ctx, "p1", { now: new Date("2026-10-06T04:30:00Z") });
    const late = await getPortionTenants(ctx, "p1", { now: new Date("2027-05-01T04:30:00Z") });
    expect(early.vacantSince).toBe("2027-03-15");
    expect(late.vacantSince).toBe("2027-03-15");
  });

  it("lets the details be edited while the tenant is still there, and keeps the date", async () => {
    const { ctx, tenancy } = await leaving("2027-03-15");
    const { tenancy: edited } = await saveTenancy(
      ctx,
      { portionId: "p1", tenant: "Asha", id: tenancy.id, expectedUpdatedAt: tenancy.updatedAt, fields: { ...FIELDS, phone: "99999 11111" } },
      { now: new Date("2026-10-07T04:30:00Z"), updatedBy: "member@example.com" },
    );
    expect(edited.phone).toBe("99999 11111");
    expect((await readTenancies(ctx.gateway))[0].moveOut).toBe("2027-03-15");
  });

  it("lets the date be changed while the tenant is still there, earlier or later", async () => {
    const { ctx, tenancy } = await leaving("2027-03-15");
    const now = new Date("2026-10-07T04:30:00Z");
    const { tenancy: moved } = await moveOutTenancy(ctx, { id: tenancy.id, expectedUpdatedAt: tenancy.updatedAt, moveOut: "2027-06-30" }, { now, updatedBy: "owner@example.com" });
    expect(moved.moveOut).toBe("2027-06-30");
    expect((await getPortionTenants(ctx, "p1", { now })).current?.moveOut).toBe("2027-06-30");
  });

  it("refuses an edit or a new date once the day has come: the tenant has moved out", async () => {
    const { ctx, tenancy } = await leaving("2027-03-15");
    const now = new Date("2027-03-15T06:00:00Z");
    for (const run of [
      () => saveTenancy(ctx, { portionId: "p1", tenant: "Asha", id: tenancy.id, expectedUpdatedAt: tenancy.updatedAt, fields: FIELDS }, { now, updatedBy: "owner@example.com" }),
      () => moveOutTenancy(ctx, { id: tenancy.id, expectedUpdatedAt: tenancy.updatedAt, moveOut: "2027-03-20" }, { now, updatedBy: "owner@example.com" }),
    ]) {
      const error = await run().then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe("conflict");
      expect((error as AppError).message).toContain("has already moved out");
    }
  });

  it("does not treat a move-out already past as leaving: it is a past tenant on the day it was saved", async () => {
    const { ctx, tenancy } = await leaving("2026-10-06");
    const data = await getPortionTenants(ctx, "p1", { now: new Date("2026-10-06T06:00:00Z") });
    expect(data.current).toBeNull();
    expect(data.past.map((t) => t.id)).toEqual([tenancy.id]);
  });
});
