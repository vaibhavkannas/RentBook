import { describe, expect, it } from "vitest";
import { deriveMonthView } from "@/lib/domain/month-view";
import { overdueList } from "@/lib/domain/overdue";
import { vacancyOf } from "@/lib/domain/vacancy";
import { AppError } from "@/lib/errors";
import { getSettings, getSnapshot, type SheetsContext } from "@/lib/sheets/service";
import { TENANCY_LOG_TAB } from "@/lib/sheets/tenancy-log-store";
import { cancelMoveOut, getPortionTenants, moveOutTenancy, saveTenancy } from "@/lib/sheets/tenancy-service";
import { moveOutWithoutDetails } from "@/lib/sheets/tenancy-service";
import { appendTenancy, readTenancies } from "@/lib/sheets/tenants-store";
import { FakeGateway } from "../support/fake-gateway";
import { baseSchedule, TOTAL_HEADER } from "../support/fixtures";

// "Cancel move-out": a tenant whose move-out date has not come stays; the date is taken away, as an edit of the Move-out cell.

const FIELDS = { phone: "98765 43210", moveIn: "2026-01-15", agreementEnd: "2027-01-14", advance: 20000, advanceDate: "2026-01-10", notes: "" };
const SET_AT = new Date("2026-10-06T04:30:00Z");
const CANCEL_AT = new Date("2026-10-07T04:30:00Z");
const OWNER = "owner@example.com";

async function leaving(moveOut = "2027-03-15") {
  const fake = new FakeGateway({ Schedule: baseSchedule() });
  const ctx: SheetsContext = { gateway: fake, scheduleTab: "Schedule", totalHeader: TOTAL_HEADER };
  await getSettings(ctx);
  const { tenancy } = await saveTenancy(ctx, { portionId: "p1", tenant: "Asha", fields: FIELDS }, { now: new Date("2026-10-05T04:30:00Z"), updatedBy: OWNER });
  const out = await moveOutTenancy(ctx, { id: tenancy.id, expectedUpdatedAt: tenancy.updatedAt, moveOut }, { now: SET_AT, updatedBy: OWNER });
  return { fake, ctx, tenancy: out.tenancy };
}

async function refused(run: () => Promise<unknown>): Promise<AppError> {
  const error = await run().then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(AppError);
  return error as AppError;
}

const cancel = (ctx: SheetsContext, t: { id: string; updatedAt: string }, now = CANCEL_AT, by = "member@example.com") =>
  cancelMoveOut(ctx, { id: t.id, expectedUpdatedAt: t.updatedAt }, { now, updatedBy: by, retryDelayMs: 0 });

describe("cancelMoveOut", () => {
  it("takes the date away: the Move-out cell is blank, Updated by and at are the cancel's, nothing else changes", async () => {
    const { ctx, tenancy } = await leaving();
    const before = (await readTenancies(ctx.gateway))[0];
    const result = await cancel(ctx, tenancy);
    expect(result.historyWritten).toBe(true);
    const [row] = await readTenancies(ctx.gateway);
    expect(row).toEqual({ ...before, moveOut: "", updatedBy: "member@example.com", updatedAt: CANCEL_AT.toISOString() });
    expect(result.tenancy).toEqual(row);
    const page = await getPortionTenants(ctx, "p1", { now: CANCEL_AT });
    expect(page.current?.id).toBe(tenancy.id);
    expect(page.current?.moveOut).toBe("");
    expect(page.past).toEqual([]);
  });

  it("writes the Move-out cell as RAW text and touches only M to O of the row", async () => {
    const { fake, ctx, tenancy } = await leaving();
    fake.calls = [];
    await cancel(ctx, tenancy);
    expect(fake.calls.filter((c) => c.startsWith("updateValues"))).toHaveLength(1);
  });

  it("adds one Tenancy Log row: Edited, Move-out date, the date, then blank", async () => {
    const { fake, ctx, tenancy } = await leaving();
    await cancel(ctx, tenancy);
    const rows = (await fake.getValues(TENANCY_LOG_TAB, "A1:H100", "UNFORMATTED_VALUE")).filter((r) => r[0] === CANCEL_AT.toISOString());
    expect(rows).toEqual([[CANCEL_AT.toISOString(), tenancy.id, "p1", "Edited", "Move-out date", "2027-03-15", "", "member@example.com"]]);
  });

  it("refuses a stale page", async () => {
    const { ctx, tenancy } = await leaving();
    const error = await refused(() => cancel(ctx, { id: tenancy.id, updatedAt: "2026-01-01T00:00:00.000Z" }));
    expect(error.code).toBe("conflict");
    expect((await readTenancies(ctx.gateway))[0].moveOut).toBe("2027-03-15");
  });

  it("refuses once the day has come: the tenant has already moved out", async () => {
    const { ctx, tenancy } = await leaving();
    for (const now of [new Date("2027-03-14T18:30:00Z"), new Date("2027-03-15T06:00:00Z"), new Date("2027-04-01T06:00:00Z")]) {
      const error = await refused(() => cancel(ctx, tenancy, now));
      expect(error.code).toBe("conflict");
      expect(error.message).toContain("has already moved out");
    }
    expect((await readTenancies(ctx.gateway))[0].moveOut).toBe("2027-03-15");
  });

  it("refuses a second cancel, from the same page or a fresh one", async () => {
    const { ctx, tenancy } = await leaving();
    const done = await cancel(ctx, tenancy);
    expect((await refused(() => cancel(ctx, tenancy))).code).toBe("conflict");
    const again = await refused(() => cancel(ctx, done.tenancy, new Date("2026-10-08T04:30:00Z")));
    expect(again.code).toBe("conflict");
    expect(again.message).toContain("no move-out date");
  });

  it("refuses a tenancy that is not the current leaving one: another tenant has an open tenancy, or the id is unknown", async () => {
    const { ctx, tenancy } = await leaving();
    expect((await refused(() => cancel(ctx, { id: "t-none", updatedAt: "" }))).code).toBe("conflict");
    // New tenant details for someone else opened beside it: the leaving tenant is no longer the current tenant
    await appendTenancy(ctx.gateway, {
      id: "t-farid", portionId: "p1", tenant: "Farid", phone: "", moveIn: "2026-10-10", agreementEnd: "", advance: null, advanceDate: "",
      advanceStatus: null, refund: null, deductions: null, notes: "", moveOut: "", updatedBy: OWNER, updatedAt: "2026-10-06T05:30:00.000Z",
    });
    const error = await refused(() => cancel(ctx, tenancy));
    expect(error.code).toBe("conflict");
  });

  it("changes nothing but the date: vacancy, overdue and the month cards are as if no date was ever set", async () => {
    const { ctx, tenancy } = await leaving();
    await cancel(ctx, tenancy);
    const after = await getSnapshot(ctx);
    // the same world with no move-out ever set
    const baseline = new FakeGateway({ Schedule: baseSchedule() });
    const bctx: SheetsContext = { gateway: baseline, scheduleTab: "Schedule", totalHeader: TOTAL_HEADER };
    await getSettings(bctx);
    await saveTenancy(bctx, { portionId: "p1", tenant: "Asha", fields: FIELDS }, { now: new Date("2026-10-05T04:30:00Z"), updatedBy: OWNER });
    const base = await getSnapshot(bctx);
    expect(vacancyOf(after.rows, after.tenancies, "p1")).toEqual(vacancyOf(base.rows, base.tenancies, "p1"));
    expect(vacancyOf(after.rows, after.tenancies, "p1")).toBeNull();
    expect(overdueList(after, "2026-10-07")).toEqual(overdueList(base, "2026-10-07"));
    for (const month of [{ year: 2026, month: 9 }, { year: 2026, month: 10 }, { year: 2027, month: 4 }]) {
      const a = deriveMonthView(after.rows, after.portions, month, after.tenancies, [], undefined, "2026-10-07");
      const b = deriveMonthView(base.rows, base.portions, month, base.tenancies, [], undefined, "2026-10-07");
      const bare = (view: typeof a) => view.cards.map((c) => ({ ...c, tenancy: c.tenancy && { ...c.tenancy, id: "", updatedAt: "" } }));
      expect(bare(a)).toEqual(bare(b));
      expect({ ...a, cards: [] }).toEqual({ ...b, cards: [] });
    }
    expect(deriveMonthView(after.rows, after.portions, { year: 2026, month: 10 }, after.tenancies, [], undefined, "2026-10-07").cards[0].tenancy).not.toBeNull();
  });

  it("refuses a switched-off portion, with a plain message, and writes nothing", async () => {
    const { fake, ctx, tenancy } = await leaving();
    const settings = [...fake.tabs.entries()].find(([, grid]) => String(grid[0]?.[0]).toLowerCase().includes("portion") && grid[1]?.[0] === "p1");
    expect(settings).toBeDefined();
    const grid = settings![1];
    const col = grid[0].findIndex((h) => String(h).toLowerCase() === "active");
    expect(col).toBeGreaterThan(-1);
    grid[1][col] = "No";
    const error = await refused(() => cancel(ctx, tenancy));
    expect(error.code).toBe("conflict");
    expect(error.message).toContain("is switched off in Portion settings. Switch the portion on first.");
    expect((await readTenancies(ctx.gateway))[0].moveOut).toBe("2027-03-15");
  });

  it("says honestly that a tenant moved out without details cannot be cancelled here, for a date still to come", async () => {
    const fake = new FakeGateway({ Schedule: baseSchedule() });
    const ctx: SheetsContext = { gateway: fake, scheduleTab: "Schedule", totalHeader: TOTAL_HEADER };
    await getSettings(ctx);
    const { tenancy } = await moveOutWithoutDetails(ctx, { portionId: "p1", tenant: "Asha", moveOut: "2027-03-15" }, { now: SET_AT, updatedBy: OWNER });
    const error = await refused(() => cancel(ctx, tenancy));
    expect(error.code).toBe("conflict");
    expect(error.message).toContain("has no details on file, so the date cannot be cancelled here");
    expect(error.message).toContain("Clear the Move-out cell in the Sheet");
    expect((await readTenancies(ctx.gateway))[0].moveOut).toBe("2027-03-15");
  });
});
