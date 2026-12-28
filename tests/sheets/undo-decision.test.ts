import { describe, expect, it } from "vitest";
import { applyChange } from "@/lib/optimistic";
import { overdueList } from "@/lib/domain/overdue";
import { isWithdrawn, type Tenancy } from "@/lib/domain/tenancy";
import { getMonthView, loadSnapshot, logPayment, undoPayment, type LogPaymentInput, type SheetsContext } from "@/lib/sheets/service";
import { LOG_TAB, SETTINGS_TAB } from "@/lib/sheets/settings-store";
import { moveOutWithoutDetails, saveTenancy } from "@/lib/sheets/tenancy-service";
import { appendTenancy, TENANTS_TAB } from "@/lib/sheets/tenants-store";
import { undoConfirmationText } from "@/lib/undo-copy";
import { FakeGateway } from "../support/fake-gateway";
import { baseSchedule, settingsGrid, TOTAL_HEADER } from "../support/fixtures";

// The one decision about what undoing a New tenant does to the Tenants tab (src/lib/domain/new-tenant-undo.ts) is written by the
// server, said by the card (its undo sentence) and shown by the month screen before the page loads again. Every scenario here
// checks the three together: the rows the server withdraws are the ones the card names, and the screen's picture is the server's.

const NOV = { year: 2026, month: 11 };
const OWNER = "owner@example.com";
let tick = 0;
const at = () => new Date(Date.UTC(2026, 10, 5, 4, 30, 0) + 1000 * ++tick);
const pays = () => ({ now: at(), retryDelayMs: 0, loggedBy: OWNER });
const saves = () => ({ now: at(), updatedBy: OWNER });

async function ready() {
  const fake = new FakeGateway({ Schedule: baseSchedule(), [SETTINGS_TAB]: settingsGrid() });
  const ctx: SheetsContext = { gateway: fake, scheduleTab: "Schedule", totalHeader: TOTAL_HEADER };
  await logPayment(ctx, { month: { year: 2026, month: 10 }, portionId: "p3", amount: 9000, dateReceived: "2026-10-05" }, pays());
  return { fake, ctx };
}
async function vacant() {
  const world = await ready();
  await moveOutWithoutDetails(world.ctx, { portionId: "p1", tenant: "Asha", moveOut: "2026-09-20" }, saves());
  return world;
}
const pay = (ctx: SheetsContext, input: Partial<LogPaymentInput>) =>
  logPayment(ctx, { month: NOV, portionId: "p1", amount: 6000, dateReceived: "2026-11-05", ...input }, pays());
const replace = (ctx: SheetsContext, name: string, was: string, input: Partial<LogPaymentInput> = {}) =>
  pay(ctx, { newTenantName: name, overwrite: true, expected: { tenant: was, count: 1, amount: 6000 }, ...input });
const undo = (ctx: SheetsContext, tenant: string) =>
  undoPayment(ctx, { month: NOV, portionId: "p1", expected: { tenant, count: 1, amount: 6000 } }, pays());
const rowsOf = async (ctx: SheetsContext) => (await loadSnapshot(ctx)).tenancies.filter((t) => t.portionId === "p1");
const stays = async (ctx: SheetsContext) => (await rowsOf(ctx)).map((t) => [t.tenant, t.moveIn, t.moveOut]);
const card = async (ctx: SheetsContext) => (await getMonthView(ctx, NOV)).cards[0];
const DETAILS = { phone: "999", moveIn: "2026-11-05" };

/** Undoes the entry and says what the card promised, what the screen showed at once, and what the server did. */
async function undoAndCompare(ctx: SheetsContext, tenant: string) {
  const before = await card(ctx);
  const shown = applyChange(before, { kind: "undo", portionId: "p1" });
  const rowsBefore = await rowsOf(ctx);
  await undo(ctx, tenant);
  const rowsAfter = await rowsOf(ctx);
  const withdrawn = rowsAfter.filter((t, i) => isWithdrawn(t) && !isWithdrawn(rowsBefore[i])).map((t) => t.tenant.trim());
  const after = await card(ctx);
  expect([...new Set(withdrawn)].sort(), "the rows the server withdrew are the ones the card named").toEqual([...(before.undoWithdraws ?? [])].sort());
  expect([shown.status, shown.vacancy?.since ?? null], "the screen's picture is the server's").toEqual([after.status, after.vacancy?.since ?? null]);
  return { before, after };
}

describe("rows the undone request added itself are always withdrawn", () => {
  it("for a returning tenant of the same name, whose details were typed with the New tenant", async () => {
    const { ctx } = await ready();
    await moveOutWithoutDetails(ctx, { portionId: "p1", tenant: "Asha", moveOut: "2026-09-20" }, saves());
    await pay(ctx, { newTenantName: "Asha", tenancy: DETAILS });
    const { before, after } = await undoAndCompare(ctx, "Asha");
    expect(before.undoWithdraws).toEqual(["Asha"]);
    expect(after.status).toBe("vacant");
    expect((await stays(ctx)).at(-1)).toEqual(["Asha", "2026-11-05", "2026-11-04"]);
  });

  it("when a payment of the portion is typed as text and cannot be read", async () => {
    const { fake, ctx } = await vacant();
    fake.tabs.get("Schedule")![3].splice(1, 3, "Bala", 1, "6,000");
    await pay(ctx, { newTenantName: "Farid", tenancy: DETAILS });
    const { before, after } = await undoAndCompare(ctx, "Farid");
    expect(before.undoWithdraws).toEqual(["Farid"]);
    expect(after.status).toBe("vacant");
  });

  it("but details added later by the owner stay when a returning tenant, or an unreadable payment, says they may have come", async () => {
    const { ctx } = await vacant();
    await pay(ctx, { newTenantName: "Asha" });
    await saveTenancy(ctx, { portionId: "p1", tenant: "Asha", fields: DETAILS }, saves());
    const { before } = await undoAndCompare(ctx, "Asha");
    expect(before.undoWithdraws).toBeUndefined();
    expect((await stays(ctx)).at(-1)).toEqual(["Asha", "2026-11-05", ""]);
  });
});

describe("details on file before the payment are left alone", () => {
  const dev = (stamp: string): Omit<Tenancy, "rowNumber"> => ({
    id: "t-dev", portionId: "p1", tenant: "Dev", phone: "", moveIn: "2026-11-01", agreementEnd: "", advance: 30000, advanceDate: "",
    advanceStatus: null, refund: null, deductions: null, notes: "", moveOut: "", updatedBy: stamp === "" ? "" : OWNER, updatedAt: stamp,
  });
  const DEV_OPEN = ["Dev", "2026-11-01", ""];

  it("after a Replace: a hand-typed row stays open and the card says nothing is taken back", async () => {
    const { fake, ctx } = await vacant();
    await appendTenancy(fake, dev(""));
    await pay(ctx, { newTenantName: "Dev" });
    await replace(ctx, "Gita", "Dev");
    const { before } = await undoAndCompare(ctx, "Gita");
    expect(before.undoWithdraws).toBeUndefined();
    expect((await stays(ctx))[1]).toEqual(DEV_OPEN);
  });

  it("after an earlier attempt that was undone", async () => {
    const { fake, ctx } = await vacant();
    await appendTenancy(fake, dev(""));
    await pay(ctx, { newTenantName: "Dev" });
    await undo(ctx, "Dev");
    await pay(ctx, { newTenantName: "Gita" });
    const { before } = await undoAndCompare(ctx, "Gita");
    expect(before.undoWithdraws).toBeUndefined();
    expect((await stays(ctx))[1]).toEqual(DEV_OPEN);
  });

  it("when a row of the name of an undone attempt is typed into the Sheet later, with a later stamp", async () => {
    const { fake, ctx } = await vacant();
    await pay(ctx, { newTenantName: "Dev" });
    await undo(ctx, "Dev");
    await pay(ctx, { newTenantName: "Gita" });
    await appendTenancy(fake, { ...dev("2099-01-01T00:00:00.000Z"), moveIn: "2026-12-01" });
    await undoAndCompare(ctx, "Gita");
    expect((await stays(ctx)).at(-1)).toEqual(["Dev", "2026-12-01", ""]);
  });

  it("without a Replace, and with no stamp to tell when it was written: the sentence says nothing is taken back", async () => {
    const { fake, ctx } = await vacant();
    await appendTenancy(fake, dev(""));
    await pay(ctx, { newTenantName: "Dev" });
    const { before } = await undoAndCompare(ctx, "Dev");
    expect(before.undoWithdraws).toBeUndefined();
    expect((await stays(ctx))[1]).toEqual(DEV_OPEN);
  });

  it("when the Payments Log times cannot be read, nothing is taken back and the card says so", async () => {
    const { fake, ctx } = await vacant();
    await pay(ctx, { newTenantName: "Farid", tenancy: DETAILS });
    for (const row of fake.tabs.get(LOG_TAB)!.slice(1)) row[0] = "soon";
    const { before } = await undoAndCompare(ctx, "Farid");
    expect(before.undoWithdraws).toBeUndefined();
  });
});

describe("a Replace", () => {
  it("names the replaced tenant whose details an undo takes back, in the undo sentence", async () => {
    const { ctx } = await vacant();
    await pay(ctx, { newTenantName: "Esha", tenancy: { ...DETAILS, advance: 50000 } });
    await replace(ctx, "Zara", "Esha");
    const { before } = await undoAndCompare(ctx, "Zara");
    expect(before.undoWithdraws).toEqual(["Esha"]);
    expect(undoConfirmationText({ tenant: "Zara", count: 1, amount: 6000 }, "Ground floor", "November 2026", before.undoWithdraws)).toContain(
      "This also takes back the details saved for Esha, who was replaced.",
    );
  });

  it("shows the portion vacant at once after three New tenants with details, each replacing the last", async () => {
    const { ctx } = await vacant();
    await pay(ctx, { newTenantName: "Aarav", tenancy: DETAILS });
    await replace(ctx, "Bina", "Aarav", { tenancy: DETAILS });
    await replace(ctx, "Chitra", "Bina", { tenancy: DETAILS });
    const { before, after } = await undoAndCompare(ctx, "Chitra");
    expect([...(before.undoWithdraws ?? [])].sort()).toEqual(["Aarav", "Bina", "Chitra"]);
    expect(after.status).toBe("vacant");
    expect(overdueList(await loadSnapshot(ctx), "2027-01-20").filter((item) => item.portionId === "p1")).toEqual([]);
  });
});
