import { describe, expect, it } from "vitest";
import { applyChange } from "@/lib/optimistic";
import { isWithdrawn } from "@/lib/domain/tenancy";
import { getMonthView, loadSnapshot, logPayment, undoPayment, type SheetsContext } from "@/lib/sheets/service";
import { SETTINGS_TAB } from "@/lib/sheets/settings-store";
import { moveOutWithoutDetails, saveTenancy } from "@/lib/sheets/tenancy-service";
import { appendTenancy } from "@/lib/sheets/tenants-store";
import { FakeGateway } from "../support/fake-gateway";
import { baseSchedule, settingsGrid, TOTAL_HEADER } from "../support/fixtures";

// For random histories of New tenants, Replaces, details typed with them or added later, hand-typed rows, undone attempts and
// unreadable payments, what the server does to the Tenants tab when the entry is undone is what the card promised (the rows it
// names) and what the month screen showed at once (the status of the card). They are all one function, so this must never differ.

const NOV = { year: 2026, month: 11 };
const NAMES = ["Asha", "Farid", "Fraid", "Gita", "Dev"];

function random(seed: number) {
  let state = seed;
  const next = () => (state = (state * 1664525 + 1013904223) % 4294967296) / 4294967296;
  return { next, pick: <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)], chance: (p: number) => next() < p };
}

describe("what an undo of a New tenant does is what the card promised and the screen showed", () => {
  it("for 250 random histories", async () => {
    let compared = 0;
    let withdrew = 0;
    for (let seed = 1; seed <= 250; seed++) {
      const roll = random(seed);
      let tick = 0;
      const clock = () => new Date(Date.UTC(2026, 10, 5, 4, 30, 0) + 1000 * ++tick);
      const pays = () => ({ now: clock(), retryDelayMs: 0, loggedBy: "owner@example.com" });
      const saves = () => ({ now: clock(), updatedBy: "owner@example.com" });
      const schedule = baseSchedule();
      const fake = new FakeGateway({ Schedule: schedule, [SETTINGS_TAB]: settingsGrid() });
      const ctx: SheetsContext = { gateway: fake, scheduleTab: "Schedule", totalHeader: TOTAL_HEADER };
      await logPayment(ctx, { month: { year: 2026, month: 10 }, portionId: "p3", amount: 9000, dateReceived: "2026-10-05" }, pays());
      const kind = roll.pick(["vacant", "let", "plain"] as const);
      if (kind === "vacant") await moveOutWithoutDetails(ctx, { portionId: "p1", tenant: "Asha", moveOut: "2026-09-20" }, saves());
      if (kind === "let") await saveTenancy(ctx, { portionId: "p1", tenant: "Asha", fields: { moveIn: "2026-01-15", phone: "1" } }, saves());
      if (roll.chance(0.15)) fake.tabs.get("Schedule")![3].splice(1, 3, "Bala", 1, "6,000");

      const attempt = async (step: () => Promise<unknown>) => {
        try {
          await step();
        } catch {
          // a refusal is part of a history too
        }
      };
      const entry = async () => (await getMonthView(ctx, NOV)).cards[0].entry;
      for (let step = 0; step < 1 + Math.floor(roll.next() * 4); step++) {
        const op = roll.pick(["new", "new", "later", "hand", "undo"] as const);
        const current = await entry();
        if (op === "new") {
          const name = roll.pick(NAMES);
          const tenancy = roll.chance(0.5) ? { moveIn: roll.pick(["2026-11-01", "2026-11-05", "2026-12-01"]), phone: "9" } : undefined;
          await attempt(() =>
            logPayment(
              ctx,
              { month: NOV, portionId: "p1", amount: 6000, dateReceived: "2026-11-05", newTenantName: name, ...(tenancy ? { tenancy } : {}), ...(current ? { overwrite: true, expected: current } : {}) },
              pays(),
            ),
          );
        } else if (op === "later" && current) {
          await attempt(() => saveTenancy(ctx, { portionId: "p1", tenant: current.tenant, fields: { moveIn: roll.pick(["2026-11-05", "2026-11-01"]), phone: "7" } }, saves()));
        } else if (op === "hand") {
          const stamp = roll.pick(["", "2026-10-01T05:00:00.000Z", "2099-01-01T05:00:00.000Z", "soon"]);
          await attempt(() =>
            appendTenancy(fake, {
              id: `t-hand-${seed}-${step}`, portionId: "p1", tenant: roll.pick(NAMES), phone: "", moveIn: roll.pick(["2026-11-01", "2026-12-01", "2026-09-01"]), agreementEnd: "",
              advance: 30000, advanceDate: "", advanceStatus: null, refund: null, deductions: null, notes: "", moveOut: "",
              updatedBy: stamp === "" ? "" : "owner@example.com", updatedAt: stamp,
            }),
          );
        } else if (op === "undo" && current) {
          await attempt(() => undoPayment(ctx, { month: NOV, portionId: "p1", expected: current }, pays()));
        }
      }

      const before = (await getMonthView(ctx, NOV)).cards[0];
      if (before.status !== "paid" || before.entry?.count !== 1) continue;
      const shown = applyChange(before, { kind: "undo", portionId: "p1" });
      const rowsBefore = (await loadSnapshot(ctx)).tenancies;
      await undoPayment(ctx, { month: NOV, portionId: "p1", expected: before.entry }, pays());
      const rowsAfter = (await loadSnapshot(ctx)).tenancies;
      const withdrawn = rowsAfter.filter((t, i) => t.portionId === "p1" && isWithdrawn(t) && !isWithdrawn(rowsBefore[i])).map((t) => t.tenant.trim());
      const after = (await getMonthView(ctx, NOV)).cards[0];
      const label = `seed ${seed}`;
      expect([...new Set(withdrawn)].sort(), `${label}: rows withdrawn`).toEqual([...(before.undoWithdraws ?? [])].sort());
      expect([shown.status, shown.vacancy?.since ?? null], `${label}: the screen's picture`).toEqual([after.status, after.vacancy?.since ?? null]);
      compared++;
      if (withdrawn.length > 0) withdrew++;
    }
    expect(compared).toBeGreaterThan(60);
    expect(withdrew).toBeGreaterThan(20);
  }, 120_000);
});
