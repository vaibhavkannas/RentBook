import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyChange } from "@/lib/optimistic";
import { isWithdrawn } from "@/lib/domain/tenancy";
import { overdueList } from "@/lib/domain/overdue";
import { getMonthView, loadSnapshot, logPayment, undoPayment, type LogPaymentInput, type SheetsContext } from "@/lib/sheets/service";
import { SETTINGS_TAB } from "@/lib/sheets/settings-store";
import { TENANCY_LOG_TAB } from "@/lib/sheets/tenancy-log-store";
import { getPortionTenants, moveOutTenancy, moveOutWithoutDetails, saveTenancy } from "@/lib/sheets/tenancy-service";
import { appendTenancy, TENANTS_TAB } from "@/lib/sheets/tenants-store";
import { FakeGateway } from "../support/fake-gateway";
import { baseSchedule, settingsGrid, TOTAL_HEADER } from "../support/fixtures";
import { captureLogs, loggedLines, type LogSpies } from "../support/logs";

// A New tenant saved with any tenancy detail adds an open row to the Tenants tab. Undoing its first payment must take that row
// back as well as the closing of the previous tenant's row: an open row of a tenant who never came made the portion read as let,
// so the tenant who left owed rent again. The row is never deleted: its Move-out date becomes the day before its Move-in date.

const month = (m: number) => (m > 12 ? { year: 2027, month: m - 12 } : { year: 2026, month: m });
const [OCT, NOV, DEC, JAN] = [10, 11, 12, 13].map(month);
const OWNER = "owner@example.com";
const MEMBER = "member@example.com";

let tick = 0;
const at = () => new Date(Date.UTC(2026, 10, 5, 4, 30, 0) + 1000 * ++tick);
const pays = (by = OWNER) => ({ now: at(), retryDelayMs: 0, loggedBy: by });
const saves = (by = OWNER) => ({ now: at(), retryDelayMs: 0, updatedBy: by });

/** p1 is let to Asha, last logged for September. Another portion pays October, so that November can be logged. */
async function ready() {
  const fake = new FakeGateway({ Schedule: baseSchedule(), [SETTINGS_TAB]: settingsGrid() });
  const ctx: SheetsContext = { gateway: fake, scheduleTab: "Schedule", totalHeader: TOTAL_HEADER };
  await logPayment(ctx, { month: OCT, portionId: "p3", amount: 9000, dateReceived: "2026-10-05" }, pays());
  return { fake, ctx };
}

const pay = (ctx: SheetsContext, input: Partial<LogPaymentInput>, by?: string) =>
  logPayment(ctx, { month: NOV, portionId: "p1", amount: 6000, dateReceived: "2026-11-05", ...input }, pays(by));
const undo = (ctx: SheetsContext, tenant: string, options: { month?: typeof NOV; amount?: number; by?: string } = {}) =>
  undoPayment(ctx, { month: options.month ?? NOV, portionId: "p1", expected: { tenant, count: 1, amount: options.amount ?? 6000 } }, pays(options.by));

const tenancies = async (ctx: SheetsContext) => (await loadSnapshot(ctx)).tenancies.filter((t) => t.portionId === "p1");
const stays = async (ctx: SheetsContext) => (await tenancies(ctx)).map((t) => [t.tenant, t.moveIn, t.moveOut]);
const cards = async (ctx: SheetsContext, months = [OCT, NOV, DEC, JAN]) => {
  const out = [];
  for (const m of months) {
    const view = await getMonthView(ctx, m);
    out.push([view.cards[0].status, view.due]);
  }
  return out;
};
const overdue = async (ctx: SheetsContext) =>
  overdueList(await loadSnapshot(ctx), "2027-01-20").filter((item) => item.portionId === "p1").map((item) => item.owed);
const history = (fake: FakeGateway) => fake.tabs.get(TENANCY_LOG_TAB)!.slice(1).map((row) => row.slice(1));

const VACANT = [["vacant", 27435], ["vacant", 27435], ["vacant", 27435], ["vacant", 27435]];
const LET = [["pending", 32885], ["pending", 32885], ["pending", 32885], ["pending", 32885]];
const ASHA = { phone: "98765 43210", moveIn: "2026-01-15", advance: 20000 };
/** What the New tenant sheet sends when only a phone is typed: the move-in date is always there. */
const ONLY_PHONE = { phone: "999", moveIn: "2026-11-05" };

describe("undoing a New tenant with details on a vacant portion", () => {
  async function vacant() {
    const { fake, ctx } = await ready();
    await moveOutWithoutDetails(ctx, { portionId: "p1", tenant: "Asha", moveOut: "2026-09-20" }, saves());
    return { fake, ctx };
  }

  it.each([
    ["on the day the rent was received", "2026-11-05"],
    ["on the 1st", "2026-11-01"],
    ["before the old tenant left", "2026-09-10"],
    ["in a later month", "2026-12-15"],
  ])("is vacant again, as when no details were typed, for a move-in %s", async (_, moveIn) => {
    const { ctx } = await vacant();
    const before = { cards: await cards(ctx), overdue: await overdue(ctx) };
    expect(before).toEqual({ cards: VACANT, overdue: [] });
    await pay(ctx, { newTenantName: "Farid", tenancy: { phone: "999", moveIn } });
    await undo(ctx, "Farid");
    expect({ cards: await cards(ctx), overdue: await overdue(ctx) }).toEqual(before);
    const rows = await tenancies(ctx);
    expect(rows.map((t) => [t.tenant, t.moveOut === ""])).toEqual([["Asha", false], ["Farid", false]]);
    expect(rows.map(isWithdrawn)).toEqual([false, true]);
    expect(rows[1]).toMatchObject({ phone: "999", moveIn });
  });

  it("gives the same months whether or not the New tenant had details, and refuses a plain payment", async () => {
    const { ctx } = await vacant();
    await pay(ctx, { newTenantName: "Farid", tenancy: ONLY_PHONE });
    await undo(ctx, "Farid");
    await expect(pay(ctx, { amount: 5450 })).rejects.toThrow("is vacant in November 2026: Asha moved out on 20 Sep 2026");
    expect(await getPortionTenants(ctx, "p1")).toMatchObject({ current: null, mismatched: null, vacantSince: "2026-09-20" });
  });

  it("is vacant since the first move-out when the same tenant was entered as coming back", async () => {
    const { ctx } = await vacant();
    await pay(ctx, { newTenantName: "Asha", tenancy: { moveIn: "2026-11-05" } });
    await undo(ctx, "Asha");
    expect(await cards(ctx)).toEqual(VACANT);
    expect(await getPortionTenants(ctx, "p1")).toMatchObject({ current: null, vacantSince: "2026-09-20" });
  });

  it("does not hide the rent of the same tenant entered again without details", async () => {
    const { ctx } = await vacant();
    await pay(ctx, { newTenantName: "Farid", tenancy: { moveIn: "2026-11-01" } });
    await undo(ctx, "Farid");
    await pay(ctx, { newTenantName: "Farid", amount: 6100 });
    // Farid lives there now: December and January are his, not vacant
    expect((await cards(ctx)).map(([status]) => status)).toEqual(["vacant", "paid", "pending", "pending"]);
    expect(await getPortionTenants(ctx, "p1")).toMatchObject({ vacantSince: null });
  });

  it("can be entered and undone again with details, and leaves no open row", async () => {
    const { ctx } = await vacant();
    for (let round = 0; round < 2; round++) {
      await pay(ctx, { newTenantName: "Farid", tenancy: ONLY_PHONE });
      await undo(ctx, "Farid");
      expect(await cards(ctx)).toEqual(VACANT);
    }
    expect((await tenancies(ctx)).filter((t) => t.moveOut === "")).toEqual([]);
  });

  it("records it in the Tenancy Log as the edit of one cell, by who undid it, and writes only M to O of the row", async () => {
    const { fake, ctx } = await vacant();
    await pay(ctx, { newTenantName: "Farid", tenancy: ONLY_PHONE });
    const farid = (await tenancies(ctx))[1];
    const before = structuredClone(fake.tabs.get(TENANTS_TAB)!);
    const logged = history(fake).length;
    const result = await undo(ctx, "Farid", { by: MEMBER });
    expect(history(fake).slice(logged)).toEqual([[farid.id, "p1", "Edited", "Move-out date", "", "2026-11-04", MEMBER]]);
    expect(result).toMatchObject({ historyWritten: true });
    const after = fake.tabs.get(TENANTS_TAB)!;
    expect(after.slice(0, 2)).toEqual(before.slice(0, 2));
    expect(after[2].slice(0, 12)).toEqual(before[2].slice(0, 12));
    expect(after).toHaveLength(before.length);
  });

  it("takes the row back when its details were edited since, by its Added row in the Tenancy Log", async () => {
    const { ctx } = await vacant();
    await pay(ctx, { newTenantName: "Farid", tenancy: ONLY_PHONE });
    const farid = (await tenancies(ctx))[1];
    await saveTenancy(
      ctx,
      { portionId: "p1", tenant: "Farid", id: farid.id, expectedUpdatedAt: farid.updatedAt, fields: { phone: "998", moveIn: "2026-11-03" } },
      saves(MEMBER),
    );
    await undo(ctx, "Farid");
    expect(await stays(ctx)).toEqual([["Asha", "", "2026-09-20"], ["Farid", "2026-11-03", "2026-11-02"]]);
    expect(await cards(ctx)).toEqual(VACANT);
  });

  it("takes the row back when the amount was edited since", async () => {
    const { ctx } = await vacant();
    await pay(ctx, { newTenantName: "Farid", tenancy: ONLY_PHONE });
    await pay(ctx, { amount: 6100, overwrite: true, expected: { tenant: "Farid", count: 1, amount: 6000 } });
    await undo(ctx, "Farid", { amount: 6100 });
    expect(await cards(ctx)).toEqual(VACANT);
  });

  it("takes back every New tenant entered over another for the month, as the undo clears the whole entry", async () => {
    const { ctx } = await vacant();
    await pay(ctx, { newTenantName: "Farid", tenancy: { moveIn: "2026-11-01" } });
    await pay(ctx, {
      newTenantName: "Gita", tenancy: { moveIn: "2026-11-08" }, overwrite: true, expected: { tenant: "Farid", count: 1, amount: 6000 },
    });
    await undo(ctx, "Gita");
    expect((await tenancies(ctx)).map((t) => [t.tenant, isWithdrawn(t), t.moveOut])).toEqual([
      ["Asha", false, "2026-09-20"], ["Farid", true, "2026-10-31"], ["Gita", true, "2026-11-07"],
    ]);
    expect(await cards(ctx)).toEqual(VACANT);
  });

  it("leaves a tenant who really started, whose rent was logged in an earlier month, with their tenancy", async () => {
    const { ctx } = await vacant();
    await pay(ctx, { newTenantName: "Farid", tenancy: ONLY_PHONE });
    await pay(ctx, { month: DEC, newTenantName: "Gita", dateReceived: "2026-12-03", tenancy: { moveIn: "2026-12-10" } });
    await undo(ctx, "Gita", { month: DEC });
    expect(await stays(ctx)).toEqual([["Asha", "", "2026-09-20"], ["Farid", "2026-11-05", ""], ["Gita", "2026-12-10", "2026-12-09"]]);
    expect((await cards(ctx)).map(([status]) => status)).toEqual(["vacant", "paid", "pending", "pending"]);
  });

  it("leaves a move-out the owner recorded for the new tenant as it is", async () => {
    const { ctx } = await vacant();
    await pay(ctx, { newTenantName: "Farid", tenancy: ONLY_PHONE });
    const farid = (await tenancies(ctx))[1];
    await moveOutTenancy(ctx, { id: farid.id, expectedUpdatedAt: farid.updatedAt, moveOut: "2026-11-20" }, saves());
    await undo(ctx, "Farid");
    expect((await stays(ctx))[1]).toEqual(["Farid", "2026-11-05", "2026-11-20"]);
    expect(await cards(ctx)).toEqual(VACANT);
  });
});

describe("undoing a New tenant with details on a let portion", () => {
  async function letToAsha() {
    const { fake, ctx } = await ready();
    await saveTenancy(ctx, { portionId: "p1", tenant: "Asha", fields: ASHA }, saves());
    return { fake, ctx, asha: (await tenancies(ctx))[0] };
  }

  it.each(["2026-11-05", "2026-11-01", "2026-12-15"])("makes the previous tenancy current again, for a move-in of %s", async (moveIn) => {
    const { ctx, asha } = await letToAsha();
    await pay(ctx, { newTenantName: "Farid", tenancy: { phone: "999", moveIn } });
    expect((await stays(ctx))[0][2]).toBe(moveIn);
    await undo(ctx, "Farid");
    const page = await getPortionTenants(ctx, "p1");
    expect(page.current).toMatchObject({ id: asha.id, tenant: "Asha", moveOut: "", phone: "98765 43210", advance: 20000 });
    expect(page.past.map((t) => t.tenant)).toEqual(["Farid"]);
    expect(await cards(ctx)).toEqual(LET);
    expect((await getMonthView(ctx, NOV)).cards[0].tenancy).toMatchObject({ id: asha.id });
  });

  it("finds the closing by the Tenancy Log when the new tenant's move-in was edited since", async () => {
    const { ctx } = await letToAsha();
    await pay(ctx, { newTenantName: "Farid", tenancy: { moveIn: "2026-11-01" } });
    const farid = (await tenancies(ctx))[1];
    await saveTenancy(
      ctx, { portionId: "p1", tenant: "Farid", id: farid.id, expectedUpdatedAt: farid.updatedAt, fields: { moveIn: "2026-11-03" } }, saves(),
    );
    await undo(ctx, "Farid");
    expect(await stays(ctx)).toEqual([["Asha", "2026-01-15", ""], ["Farid", "2026-11-03", "2026-11-02"]]);
  });

  it("goes back to the first tenant when two New tenants were entered over each other", async () => {
    const { ctx } = await letToAsha();
    await pay(ctx, { newTenantName: "Farid", tenancy: { moveIn: "2026-11-01" } });
    await pay(ctx, {
      newTenantName: "Gita", tenancy: { moveIn: "2026-11-08" }, overwrite: true, expected: { tenant: "Farid", count: 1, amount: 6000 },
    });
    await undo(ctx, "Gita");
    expect(await getPortionTenants(ctx, "p1")).toMatchObject({ current: { tenant: "Asha" }, vacantSince: null });
    expect(await cards(ctx)).toEqual(LET);
  });

  it("records both rows in the one append, and writes both in one write", async () => {
    const { fake, ctx, asha } = await letToAsha();
    await pay(ctx, { newTenantName: "Farid", tenancy: ONLY_PHONE });
    const farid = (await tenancies(ctx))[1];
    const logged = history(fake).length;
    fake.calls = [];
    await undo(ctx, "Farid");
    expect(history(fake).slice(logged)).toEqual([
      [farid.id, "p1", "Edited", "Move-out date", "", "2026-11-04", OWNER],
      [asha.id, "p1", "Edited", "Move-out date", "2026-11-05", "", OWNER],
    ]);
    expect(fake.calls.filter((call) => ["appendRow", "updateValues", "appendRows"].includes(call))).toEqual([
      "updateValues", "appendRow", "updateValues", "appendRows",
    ]);
  });

  it("keeps a tenant with no details on file due when the New tenant had the same name", async () => {
    const { ctx } = await ready();
    await pay(ctx, { newTenantName: "Asha", tenancy: { moveIn: "2026-11-01" } });
    await undo(ctx, "Asha");
    // she never left: nothing may read as a move-out and hide her rent
    expect(await cards(ctx)).toEqual(LET);
    expect((await tenancies(ctx)).filter((t) => t.moveOut === "")).toEqual([]);
  });

  it("takes back details added later on the tenant page, when the Schedule holds no other payment of that tenant, and opens the old tenant again", async () => {
    const { ctx } = await letToAsha();
    await pay(ctx, { newTenantName: "Farid" });
    // the details came later, with Add details
    await saveTenancy(ctx, { portionId: "p1", tenant: "Farid", fields: ONLY_PHONE }, saves());
    await undo(ctx, "Farid");
    expect(await stays(ctx)).toEqual([["Asha", "2026-01-15", ""], ["Farid", "2026-11-05", "2026-11-04"]]);
    expect(await cards(ctx)).toEqual(LET);
  });

  it("leaves details added later alone when the tenant has other payments in the Schedule", async () => {
    const { ctx } = await letToAsha();
    // Asha has paid August and September: a New tenant of the same name starts her count again, and her details are hers
    await pay(ctx, { newTenantName: "ASHA" });
    const before = await stays(ctx);
    await undo(ctx, "ASHA");
    expect(await stays(ctx)).toEqual(before);
  });
});

describe("undoing a New tenant whose details were added afterwards", () => {
  /** Asha's last rent is September and she moved out on the 20th (the vacant portion of the sections above). */
  async function vacantAfterAsha() {
    const { fake, ctx } = await ready();
    await moveOutWithoutDetails(ctx, { portionId: "p1", tenant: "Asha", moveOut: "2026-09-20" }, saves());
    return { fake, ctx };
  }

  it("is vacant again, owes nothing for the departed tenant, and refuses a plain log, on a vacant portion", async () => {
    const { ctx } = await vacantAfterAsha();
    const before = { cards: await cards(ctx), overdue: await overdue(ctx) };
    await pay(ctx, { newTenantName: "Farid" });
    await saveTenancy(ctx, { portionId: "p1", tenant: "Farid", fields: ONLY_PHONE }, saves());
    await undo(ctx, "Farid");
    expect({ cards: await cards(ctx), overdue: await overdue(ctx) }).toEqual({ cards: VACANT, overdue: [] });
    expect(before).toEqual({ cards: VACANT, overdue: [] });
    expect(await stays(ctx)).toEqual([["Asha", "", "2026-09-20"], ["Farid", "2026-11-05", "2026-11-04"]]);
    await expect(pay(ctx, { amount: 5450 })).rejects.toThrow("is vacant in November 2026");
    expect(await getPortionTenants(ctx, "p1")).toMatchObject({ current: null, vacantSince: "2026-09-20" });
  });

  it("is recorded in the Tenancy Log as an edit of the row's Move-out date, by who undid it", async () => {
    const { fake, ctx } = await vacantAfterAsha();
    await pay(ctx, { newTenantName: "Farid" });
    await saveTenancy(ctx, { portionId: "p1", tenant: "Farid", fields: ONLY_PHONE }, saves());
    const farid = (await tenancies(ctx))[1];
    const logged = history(fake).length;
    await undo(ctx, "Farid", { by: MEMBER });
    expect(history(fake).slice(logged)).toEqual([[farid.id, "p1", "Edited", "Move-out date", "", "2026-11-04", MEMBER]]);
  });

  it("still takes it back when the Tenancy Log cannot be read", async () => {
    const { fake, ctx } = await vacantAfterAsha();
    await pay(ctx, { newTenantName: "Farid" });
    await saveTenancy(ctx, { portionId: "p1", tenant: "Farid", fields: ONLY_PHONE }, saves());
    const readMany = fake.getManyValues.bind(fake);
    fake.getManyValues = async (requests, render) => {
      if (requests.some((request) => request.tab === TENANCY_LOG_TAB)) throw new Error("getManyValues failed on the Tenancy Log");
      return readMany(requests, render);
    };
    await undo(ctx, "Farid");
    expect((await stays(ctx))[1]).toEqual(["Farid", "2026-11-05", "2026-11-04"]);
  });

  it("leaves the details alone when the undo itself could not be confirmed, and a later undo takes them back", async () => {
    const { fake, ctx } = await vacantAfterAsha();
    await pay(ctx, { newTenantName: "Farid" });
    await saveTenancy(ctx, { portionId: "p1", tenant: "Farid", fields: ONLY_PHONE }, saves());
    const write = fake.updateValues.bind(fake);
    let fail = true;
    fake.updateValues = async (writes) => {
      if (fail && writes.some((item) => item.tab === "Schedule")) throw new Error("write failed");
      return write(writes);
    };
    await expect(undo(ctx, "Farid")).rejects.toThrow();
    fail = false;
    expect((await stays(ctx))[1]).toEqual(["Farid", "2026-11-05", ""]);
    await undo(ctx, "Farid");
    expect((await stays(ctx))[1]).toEqual(["Farid", "2026-11-05", "2026-11-04"]);
    expect(await cards(ctx)).toEqual(VACANT);
  });
});

describe("undoing a New tenant that was typed wrong and Replaced", () => {
  const REPLACE = { overwrite: true, expected: { tenant: "Fraid", count: 1, amount: 6000 } };

  it("withdraws the typo's row too, and leaves a vacant portion vacant with nothing owed", async () => {
    const { ctx } = await ready();
    await moveOutWithoutDetails(ctx, { portionId: "p1", tenant: "Asha", moveOut: "2026-09-20" }, saves());
    await pay(ctx, { newTenantName: "Fraid" });
    await saveTenancy(ctx, { portionId: "p1", tenant: "Fraid", fields: ONLY_PHONE }, saves());
    await pay(ctx, { newTenantName: "Farid", ...REPLACE });
    await undo(ctx, "Farid");
    expect(await stays(ctx)).toEqual([["Asha", "", "2026-09-20"], ["Fraid", "2026-11-05", "2026-11-04"]]);
    expect({ cards: await cards(ctx), overdue: await overdue(ctx) }).toEqual({ cards: VACANT, overdue: [] });
  });

  it("opens only the old tenant on a let portion, never the typo", async () => {
    const { ctx } = await ready();
    await saveTenancy(ctx, { portionId: "p1", tenant: "Asha", fields: ASHA }, saves());
    await pay(ctx, { newTenantName: "Fraid" });
    await saveTenancy(ctx, { portionId: "p1", tenant: "Fraid", fields: ONLY_PHONE }, saves());
    await pay(ctx, { newTenantName: "Farid", ...REPLACE });
    await undo(ctx, "Farid");
    expect(await stays(ctx)).toEqual([["Asha", "2026-01-15", ""], ["Fraid", "2026-11-05", "2026-11-04"]]);
    expect(await cards(ctx)).toEqual(LET);
  });

  it("keeps the earlier name's row when that name has other payments in the Schedule", async () => {
    const { ctx } = await ready();
    await saveTenancy(ctx, { portionId: "p1", tenant: "Asha", fields: ASHA }, saves());
    // Asha has paid August and September, so she is a real tenant: a New tenant of that name replaced by another undoes to her
    await pay(ctx, { newTenantName: "Asha" });
    await pay(ctx, { newTenantName: "Farid", overwrite: true, expected: { tenant: "Asha", count: 1, amount: 6000 } });
    await undo(ctx, "Farid");
    expect((await stays(ctx))[0]).toEqual(["Asha", "2026-01-15", ""]);
  });
});

describe("undoing a New tenant: what is left alone", () => {
  /** Dev's row, as the owner typed it into the Tenants tab before any payment of Dev (stamp: older than the payment, or none). */
  const dev = (updatedAt: string, updatedBy: string) => ({
    id: "t-dev", portionId: "p1", tenant: "Dev", phone: "", moveIn: "2026-11-01", agreementEnd: "", advance: 30000, advanceDate: "",
    advanceStatus: null, refund: null, deductions: null, notes: "", moveOut: "", updatedBy, updatedAt,
  });

  it.each([
    ["saved earlier", "2026-10-01T05:00:00.000Z", OWNER],
    ["typed by hand with no stamp", "", ""],
  ])("leaves details that were on file before the payment: %s", async (_what, updatedAt, updatedBy) => {
    const { fake, ctx } = await ready();
    await moveOutWithoutDetails(ctx, { portionId: "p1", tenant: "Asha", moveOut: "2026-09-20" }, saves());
    await appendTenancy(fake, dev(updatedAt, updatedBy));
    await pay(ctx, { newTenantName: "Dev" });
    await undo(ctx, "Dev");
    expect((await stays(ctx))[1]).toEqual(["Dev", "2026-11-01", ""]);
  });

  it("leaves details alone when a payment of that tenant cannot be read (an amount typed as text)", async () => {
    const { fake, ctx } = await ready();
    await moveOutWithoutDetails(ctx, { portionId: "p1", tenant: "Asha", moveOut: "2026-09-20" }, saves());
    // October: Farid's first payment, with the amount typed as text, so it is no payment the app can read
    fake.tabs.get("Schedule")![3].splice(1, 3, "Farid", 1, "6,000");
    await pay(ctx, { newTenantName: "Farid" });
    await saveTenancy(ctx, { portionId: "p1", tenant: "Farid", fields: ONLY_PHONE }, saves());
    await undo(ctx, "Farid");
    expect((await stays(ctx))[1]).toEqual(["Farid", "2026-11-05", ""]);
  });
});

describe("the card, the month screen's own picture of an undo, and the server agree", () => {
  const cardOf = async (ctx: SheetsContext, m = NOV) => (await getMonthView(ctx, m)).cards[0];

  /** The status the screen shows at once for the undo, and the one the server's own month gives after it. */
  async function bothAfterUndo(ctx: SheetsContext, tenant: string) {
    const before = await cardOf(ctx);
    const shown = applyChange(before, { kind: "undo", portionId: "p1" });
    await undo(ctx, tenant);
    const after = await cardOf(ctx);
    return { before, shown: [shown.status, shown.next?.tenant ?? null], real: [after.status, after.next?.tenant ?? null] };
  }

  it("a New tenant with details typed later: sentence, and the same picture", async () => {
    const { ctx } = await ready();
    await moveOutWithoutDetails(ctx, { portionId: "p1", tenant: "Asha", moveOut: "2026-09-20" }, saves());
    await pay(ctx, { newTenantName: "Farid" });
    await saveTenancy(ctx, { portionId: "p1", tenant: "Farid", fields: ONLY_PHONE }, saves());
    const { before, shown, real } = await bothAfterUndo(ctx, "Farid");
    expect(before.undoWithdraws).toEqual(["Farid"]);
    expect(shown).toEqual(real);
    expect(real[0]).toBe("vacant");
  });

  it("a returning tenant with details added later: no sentence, details stay, and the same picture", async () => {
    const { ctx } = await ready();
    await moveOutWithoutDetails(ctx, { portionId: "p1", tenant: "Asha", moveOut: "2026-09-20" }, saves());
    await pay(ctx, { newTenantName: "Asha" });
    await saveTenancy(ctx, { portionId: "p1", tenant: "Asha", fields: ONLY_PHONE }, saves());
    const { before, shown, real } = await bothAfterUndo(ctx, "Asha");
    expect(before.undoWithdraws).toBeUndefined();
    expect(shown).toEqual(real);
    expect(real).toEqual(["pending", "Asha"]);
    expect((await stays(ctx)).at(-1)).toEqual(["Asha", "2026-11-05", ""]);
  });

  it("a long-standing tenant's first payment of a new cycle: no sentence, details stay", async () => {
    const { ctx } = await ready();
    await saveTenancy(ctx, { portionId: "p1", tenant: "Asha", fields: ASHA }, saves());
    // Asha has paid August and September; a payment 1 of hers in November starts a new cycle by hand
    await pay(ctx, { newTenantName: "Asha" });
    const before = await cardOf(ctx);
    expect(before.entry).toMatchObject({ tenant: "Asha", count: 1 });
    expect(before.tenancy).not.toBeNull();
    expect(before.undoWithdraws).toBeUndefined();
  });

  it("a Replaced typo: the picture shows the portion vacant, as the server does", async () => {
    const { ctx } = await ready();
    await moveOutWithoutDetails(ctx, { portionId: "p1", tenant: "Asha", moveOut: "2026-09-20" }, saves());
    await pay(ctx, { newTenantName: "Fraid" });
    await saveTenancy(ctx, { portionId: "p1", tenant: "Fraid", fields: ONLY_PHONE }, saves());
    await pay(ctx, { newTenantName: "Farid", overwrite: true, expected: { tenant: "Fraid", count: 1, amount: 6000 } });
    const { shown, real } = await bothAfterUndo(ctx, "Farid");
    expect(shown).toEqual(real);
    expect(real[0]).toBe("vacant");
  });

  it("a payment that cannot be read keeps the sentence off", async () => {
    const { fake, ctx } = await ready();
    await moveOutWithoutDetails(ctx, { portionId: "p1", tenant: "Asha", moveOut: "2026-09-20" }, saves());
    fake.tabs.get("Schedule")![3].splice(1, 3, "Farid", 1, "6,000");
    await pay(ctx, { newTenantName: "Farid" });
    await saveTenancy(ctx, { portionId: "p1", tenant: "Farid", fields: ONLY_PHONE }, saves());
    expect((await cardOf(ctx)).undoWithdraws).toBeUndefined();
  });
});

describe("when the tenancy cannot be taken back", () => {
  let logs: LogSpies;
  beforeEach(() => {
    logs = captureLogs();
  });
  afterEach(() => vi.restoreAllMocks());

  it("still takes back a row with its first stamp when the Tenancy Log cannot be read", async () => {
    const { fake, ctx } = await ready();
    await saveTenancy(ctx, { portionId: "p1", tenant: "Asha", fields: ASHA }, saves());
    await pay(ctx, { newTenantName: "Farid", tenancy: { moveIn: "2026-11-01" } });
    const readMany = fake.getManyValues.bind(fake);
    fake.getManyValues = async (requests, render) => {
      if (requests.some((request) => request.tab === TENANCY_LOG_TAB)) throw new Error("getManyValues failed on the Tenancy Log");
      return readMany(requests, render);
    };
    await undo(ctx, "Farid");
    expect(await stays(ctx)).toEqual([["Asha", "2026-01-15", ""], ["Farid", "2026-11-01", "2026-10-31"]]);
  });

  it("stands as an undo, says so in the log and names nobody, when an edited row needs the log and it cannot be read", async () => {
    const { fake, ctx } = await ready();
    await pay(ctx, { newTenantName: "Farid", tenancy: ONLY_PHONE });
    const farid = (await tenancies(ctx))[0];
    await saveTenancy(
      ctx, { portionId: "p1", tenant: "Farid", id: farid.id, expectedUpdatedAt: farid.updatedAt, fields: { phone: "998", moveIn: "2026-11-05" } }, saves(),
    );
    const readMany = fake.getManyValues.bind(fake);
    fake.getManyValues = async (requests, render) => {
      if (requests.some((request) => request.tab === TENANCY_LOG_TAB)) throw new Error("getManyValues failed on the Tenancy Log");
      return readMany(requests, render);
    };
    expect(await undo(ctx, "Farid")).toMatchObject({ removed: { tenant: "Farid" }, logWritten: true });
    // Farid has no other payment: his row is withdrawn without the Tenancy Log
    expect((await stays(ctx))[0][2]).toBe("2026-11-04");
    const lines = loggedLines(logs.warn);
    expect(lines).toEqual([expect.objectContaining({ event: "undo-facts-unread" })]);
    expect(JSON.stringify(lines)).not.toMatch(/Asha|Farid|99[89]/);
  });
});
