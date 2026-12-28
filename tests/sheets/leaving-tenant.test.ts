import { describe, expect, it } from "vitest";
import { AppError } from "@/lib/errors";
import { getSettings, type SheetsContext } from "@/lib/sheets/service";
import { getPortionTenants, moveOutTenancy, saveTenancy } from "@/lib/sheets/tenancy-service";
import { appendTenancy, readTenancies, TENANTS_TAB } from "@/lib/sheets/tenants-store";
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

const EDIT_NOW = new Date("2026-10-07T04:30:00Z");
const hand = (over: Record<string, unknown>) => ({
  id: "t-farid", portionId: "p1", tenant: "Farid", phone: "", moveIn: "2026-10-01", agreementEnd: "", advance: null, advanceDate: "",
  advanceStatus: null, refund: null, deductions: null, notes: "", moveOut: "", updatedBy: "owner@example.com", updatedAt: "2026-10-01T05:00:00.000Z",
  ...over,
}) as Parameters<typeof appendTenancy>[1];

async function refused(run: () => Promise<unknown>): Promise<AppError> {
  const error = await run().then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(AppError);
  return error as AppError;
}

describe("changing the Move-in date of a tenant who is leaving", () => {
  const edit = (ctx: SheetsContext, tenancy: { id: string; updatedAt: string }, moveIn: string) =>
    saveTenancy(ctx, { portionId: "p1", tenant: "Asha", id: tenancy.id, expectedUpdatedAt: tenancy.updatedAt, fields: { ...FIELDS, moveIn, agreementEnd: "" } }, { now: EDIT_NOW, updatedBy: "owner@example.com" });

  it("refuses a Move-in after the Move-out date, even by one day, with a message on the move-in field", async () => {
    const { ctx, tenancy } = await leaving("2027-03-15");
    for (const moveIn of ["2027-03-16", "2027-05-01"]) {
      const error = await refused(() => edit(ctx, tenancy, moveIn));
      expect(error.code, moveIn).toBe("validation");
      expect(error.details).toEqual({ field: "fields.moveIn" });
      expect(error.message).toBe("Move-in date cannot be after the move-out date (15 Mar 2027).");
    }
    expect((await readTenancies(ctx.gateway))[0].moveIn).toBe("2026-01-15");
  });

  it("allows a Move-in on the Move-out day itself, and any day before it", async () => {
    const { ctx, tenancy } = await leaving("2027-03-15");
    const { tenancy: same } = await edit(ctx, tenancy, "2027-03-15");
    expect(same.moveIn).toBe("2027-03-15");
    const { tenancy: earlier } = await edit(ctx, same, "2026-02-01");
    expect(earlier.moveIn).toBe("2026-02-01");
  });

  it("does not check anything against a tenancy with no Move-out date", async () => {
    const fake = new FakeGateway({ Schedule: baseSchedule() });
    const ctx: SheetsContext = { gateway: fake, scheduleTab: "Schedule", totalHeader: TOTAL_HEADER };
    await getSettings(ctx);
    const { tenancy } = await saveTenancy(ctx, { portionId: "p1", tenant: "Asha", fields: FIELDS }, OPTIONS);
    expect((await edit(ctx, tenancy, "2030-01-01")).tenancy.moveIn).toBe("2030-01-01");
  });
});

describe("a leaving tenant after another tenant took over", () => {
  it("refuses to change the old tenant's Move-out date or details when a tenant with no Move-out date is now there", async () => {
    const { ctx, tenancy } = await leaving("2027-03-15");
    await appendTenancy(ctx.gateway, hand({}));
    const now = EDIT_NOW;
    for (const run of [
      () => moveOutTenancy(ctx, { id: tenancy.id, expectedUpdatedAt: tenancy.updatedAt, moveOut: "2027-03-20" }, { now, updatedBy: "owner@example.com" }),
      () => saveTenancy(ctx, { portionId: "p1", tenant: "Asha", id: tenancy.id, expectedUpdatedAt: tenancy.updatedAt, fields: FIELDS }, { now, updatedBy: "owner@example.com" }),
    ]) {
      const error = await refused(run);
      expect(error.code).toBe("conflict");
      expect(error.message).toContain("Asha is no longer the current tenant");
    }
    expect((await readTenancies(ctx.gateway))[0].moveOut).toBe("2027-03-15");
  });

  it("keeps the tenant who is named by the Schedule as the current one when a later leaving row is of another name", async () => {
    const { ctx, tenancy } = await leaving("2027-03-15");
    // Farid came after Asha, got details and a future move-out; his New tenant was then undone, so the Schedule names Asha again
    await appendTenancy(ctx.gateway, hand({ moveOut: "2027-05-01" }));
    const data = await getPortionTenants(ctx, "p1", { now: EDIT_NOW });
    expect(data.current?.id).toBe(tenancy.id);
    expect(data.past.map((t) => t.tenant)).toEqual(["Farid"]);
    // and Asha can still be changed
    const { tenancy: moved } = await moveOutTenancy(ctx, { id: tenancy.id, expectedUpdatedAt: tenancy.updatedAt, moveOut: "2027-03-20" }, { now: EDIT_NOW, updatedBy: "owner@example.com" });
    expect(moved.moveOut).toBe("2027-03-20");
  });
});

describe("changing only the Move-out date of a tenant who is leaving, from a page that is out of date about the amounts", () => {
  const handEdit = async (fake: FakeGateway, id: string, refund: unknown, deductions: unknown) => {
    const row = (await readTenancies(fake))[0].rowNumber;
    const grid = fake.tabs.get(TENANTS_TAB)!;
    grid[row - 1][9] = refund;
    grid[row - 1][10] = deductions;
  };
  const NOW = { ...OPTIONS, now: new Date("2026-10-07T04:30:00Z") };

  it("keeps a Refund and Deductions corrected by hand in the Sheet when the form sends only the date (blank)", async () => {
    const { fake, ctx, tenancy } = await leaving("2027-03-15");
    const first = await moveOutTenancy(ctx, { id: tenancy.id, expectedUpdatedAt: tenancy.updatedAt, moveOut: "2027-03-15", refund: 15000, deductions: 5000 }, NOW);
    await handEdit(fake, tenancy.id, 16000, 4000);
    const { tenancy: saved } = await moveOutTenancy(ctx, { id: tenancy.id, expectedUpdatedAt: first.tenancy.updatedAt, moveOut: "2027-04-01" }, NOW);
    expect(saved.moveOut).toBe("2027-04-01");
    const [row] = await readTenancies(fake);
    expect([row.refund, row.deductions]).toEqual([16000, 4000]);
  });

  it("keeps a non-whole amount typed by hand in the Sheet (12000.5) and still saves the new date", async () => {
    const { fake, ctx, tenancy } = await leaving("2027-03-15");
    await handEdit(fake, tenancy.id, 12000.5, 250.25);
    const { tenancy: saved } = await moveOutTenancy(ctx, { id: tenancy.id, expectedUpdatedAt: tenancy.updatedAt, moveOut: "2027-04-01" }, NOW);
    expect(saved.moveOut).toBe("2027-04-01");
    const [row] = await readTenancies(fake);
    expect([row.refund, row.deductions]).toEqual([12000.5, 250.25]);
  });

  it("writes a typed Refund and Deductions, replacing the recorded ones", async () => {
    const { fake, ctx, tenancy } = await leaving("2027-03-15");
    const first = await moveOutTenancy(ctx, { id: tenancy.id, expectedUpdatedAt: tenancy.updatedAt, moveOut: "2027-03-15", refund: 15000, deductions: 5000 }, NOW);
    await moveOutTenancy(ctx, { id: tenancy.id, expectedUpdatedAt: first.tenancy.updatedAt, moveOut: "2027-03-15", refund: 9000, deductions: 0 }, NOW);
    const [row] = await readTenancies(fake);
    expect([row.refund, row.deductions]).toEqual([9000, 0]);
  });
});
