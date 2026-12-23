import { describe, expect, it } from "vitest";
import { deriveMonthView } from "@/lib/domain/month-view";
import { overdueList } from "@/lib/domain/overdue";
import { deriveYearView } from "@/lib/domain/year-view";
import { setPortionActive } from "@/lib/sheets/portion-service";
import { loadSnapshot, logPayment, undoPayment, type SheetsContext } from "@/lib/sheets/service";
import { SETTINGS_TAB } from "@/lib/sheets/settings-store";
import { moveOutTenancy, moveOutWithoutDetails, saveTenancy } from "@/lib/sheets/tenancy-service";
import { FakeGateway } from "../support/fake-gateway";
import { baseSchedule, PORTIONS, settingsGrid, TOTAL_HEADER } from "../support/fixtures";
import { snapshotOf } from "../support/grid-diff";

// Asha leaves p1 on 20 September, October and November stand empty, and the next tenant starts in December. Whatever is
// saved about the next tenant, the empty months stay vacant: nobody owes rent for them.

const month = (m: number) => ({ year: 2026, month: m });
const [OCT, NOV, DEC] = [10, 11, 12].map(month);
const on = (day: string) => ({
  now: new Date(`${day}T10:00:00Z`),
  loggedBy: "owner@example.com",
  updatedBy: "owner@example.com",
  retryDelayMs: 0,
});

async function emptySinceSeptember() {
  const fake = new FakeGateway({ Schedule: baseSchedule(), [SETTINGS_TAB]: settingsGrid() });
  const ctx: SheetsContext = { gateway: fake, scheduleTab: "Schedule", totalHeader: TOTAL_HEADER };
  await moveOutWithoutDetails(ctx, { portionId: "p1", tenant: "Asha", moveOut: "2026-09-20" }, on("2026-09-20"));
  // another portion pays, so the months have rows
  for (const at of [OCT, NOV]) {
    const day = `2026-${at.month}-02`;
    await logPayment(ctx, { month: at, portionId: "p3", amount: 9000, dateReceived: day }, on(day));
  }
  return { fake, ctx };
}

const startInDecember = (ctx: SheetsContext, name: string, moveIn?: string) =>
  logPayment(
    ctx,
    { month: DEC, portionId: "p1", amount: 6000, dateReceived: "2026-12-01", newTenantName: name, ...(moveIn ? { tenancy: { moveIn } } : {}) },
    on("2026-12-01"),
  );

/** What the screens say of p1 on 10 December 2026. */
async function figures(ctx: SheetsContext) {
  const snapshot = await loadSnapshot(ctx);
  const view = (at: typeof OCT) => deriveMonthView(snapshot.rows, snapshot.portions, at, snapshot.tenancies);
  const year = deriveYearView(snapshot, 2026, "2026-12-10").rows[0];
  return {
    cards: [OCT, NOV, DEC].map((at) => view(at).cards[0].status),
    octoberDue: view(OCT).due,
    year: year.cells.slice(7).map((cell) => cell.state),
    yearDue: year.due,
    overdue: overdueList(snapshot, "2026-12-10").filter((item) => item.portionId === "p1").map((item) => item.owed),
  };
}

const GAP = {
  cards: ["vacant", "vacant", "paid"],
  octoberDue: 27435,
  year: ["paid", "paid", "vacant", "vacant", "paid"],
  yearDue: 5450 + 5450 + 6000,
  overdue: [],
};

describe("the empty months before the next tenant starts", () => {
  it("are vacant when the next tenant has no details", async () => {
    const { ctx } = await emptySinceSeptember();
    await startInDecember(ctx, "Zara");
    expect(await figures(ctx)).toEqual(GAP);
  });

  it("stay vacant when the next tenant is added with details", async () => {
    const { ctx } = await emptySinceSeptember();
    await startInDecember(ctx, "Zara", "2026-12-01");
    expect(await figures(ctx)).toEqual(GAP);
  });

  it("stay vacant when the details are added later on the tenant page", async () => {
    const { ctx } = await emptySinceSeptember();
    await startInDecember(ctx, "Zara");
    await saveTenancy(ctx, { portionId: "p1", tenant: "Zara", fields: { moveIn: "2026-12-01" } }, on("2026-12-02"));
    expect(await figures(ctx)).toEqual(GAP);
  });

  it("stay vacant when the same tenant comes back, and after they leave again", async () => {
    const { ctx } = await emptySinceSeptember();
    await startInDecember(ctx, "Asha", "2026-12-01");
    // December is measured against the same tenant's rent of 5,450, as for any month of a tenant who is known
    const gap = { ...GAP, yearDue: 3 * 5450 };
    expect(await figures(ctx)).toEqual(gap);
    const stay = (await loadSnapshot(ctx)).tenancies.find((t) => t.portionId === "p1" && t.moveOut === "")!;
    await moveOutTenancy(ctx, { id: stay.id, expectedUpdatedAt: stay.updatedAt, moveOut: "2026-12-20" }, on("2026-12-20"));
    expect(await figures(ctx)).toEqual(gap);
  });

  it("refuse a plain payment in the leaver's name, and write nothing", async () => {
    const { fake, ctx } = await emptySinceSeptember();
    await startInDecember(ctx, "Zara", "2026-12-01");
    const before = snapshotOf(fake);
    await expect(
      logPayment(ctx, { month: OCT, portionId: "p1", amount: 5450, dateReceived: "2026-12-02" }, on("2026-12-02")),
    ).rejects.toThrow("is vacant in October 2026: Asha moved out on 20 Sep 2026");
    expect(snapshotOf(fake)).toEqual(before);
  });

  it("stay vacant when the New tenant is undone, which leaves the details open", async () => {
    const { ctx } = await emptySinceSeptember();
    const logged = await startInDecember(ctx, "Zara", "2026-12-01");
    await undoPayment(ctx, { month: DEC, portionId: "p1", expected: logged.entry }, on("2026-12-02"));
    // the details still say Zara is there from December
    expect(await figures(ctx)).toMatchObject({ cards: ["vacant", "vacant", "pending"], octoberDue: 27435 });
  });

  it("have no card for a switched-off portion, which is still not switched off while a tenancy is to start", async () => {
    const { ctx } = await emptySinceSeptember();
    await saveTenancy(ctx, { portionId: "p1", tenant: "Asha", fields: { moveIn: "2026-12-15" } }, on("2026-10-02"));
    await expect(setPortionActive(ctx, { id: "p1", active: false, today: "2026-10-05" })).rejects.toThrow("still has a tenant (Asha)");
    // switched off by hand in the Sheet
    const { rows, tenancies } = await loadSnapshot(ctx);
    const off = PORTIONS.map((portion) => ({ ...portion, inactive: portion.id === "p1" }));
    const shows = (at: typeof OCT) => deriveMonthView(rows, off, at, tenancies).cards.some((card) => card.portionId === "p1");
    expect([OCT, NOV, DEC].map(shows)).toEqual([false, false, true]);
  });
});
