import { describe, expect, it } from "vitest";
import { deriveMonthView } from "@/lib/domain/month-view";
import { applyChange } from "@/lib/optimistic";
import type { MonthView } from "@/lib/domain/types";
import { windowViews } from "@/lib/month-window";
import { getMonthView, getSettings, getSnapshot, type SheetsContext } from "@/lib/sheets/service";
import { getPortionTenants } from "@/lib/sheets/tenancy-service";
import { appendTenancy } from "@/lib/sheets/tenants-store";
import { todayIso } from "@/lib/domain/year-month";
import { FakeGateway } from "../support/fake-gateway";
import { baseSchedule, TOTAL_HEADER } from "../support/fixtures";

// The month card of a tenant with a move-out date still to come keeps their details (chips, "Details" link), by the rule the tenant
// page uses to keep them as the current tenant (see leavingTenancy). Nothing else about the card changes.

const hand = (over: Record<string, unknown>) =>
  ({
    id: "t-x", portionId: "p1", tenant: "Asha", phone: "98765 43210", moveIn: "2026-01-15", agreementEnd: "2027-01-14", advance: 20000,
    advanceDate: "2026-01-10", advanceStatus: null, refund: null, deductions: null, notes: "", moveOut: "", updatedBy: "owner@example.com",
    updatedAt: "2026-01-15T05:00:00.000Z", ...over,
  }) as Parameters<typeof appendTenancy>[1];

async function world(tenancies: Array<Record<string, unknown>>) {
  const fake = new FakeGateway({ Schedule: baseSchedule() });
  const ctx: SheetsContext = { gateway: fake, scheduleTab: "Schedule", totalHeader: TOTAL_HEADER };
  await getSettings(ctx);
  for (const row of tenancies) await appendTenancy(ctx.gateway, hand(row));
  return ctx;
}

const card = (view: MonthView, id = "p1") => view.cards.find((c) => c.portionId === id)!;
const OCT = { year: 2026, month: 10 };

describe("the month card of a leaving tenant", () => {
  it("keeps the details until the day, and says Add details as before without the day", async () => {
    const ctx = await world([{ moveOut: "2027-03-15" }]);
    const { portions, rows, tenancies } = await getSnapshot(ctx);
    expect(card(deriveMonthView(rows, portions, OCT, tenancies, [], undefined, "2026-10-06")).tenancy).toMatchObject({ phone: "98765 43210" });
    expect(card(deriveMonthView(rows, portions, OCT, tenancies, [], undefined, "2027-03-14")).tenancy).not.toBeNull();
    // the day has come: a past tenant
    expect(card(deriveMonthView(rows, portions, OCT, tenancies, [], undefined, "2027-03-15")).tenancy).toBeNull();
    // callers that give no day keep the old behaviour
    expect(card(deriveMonthView(rows, portions, OCT, tenancies)).tenancy).toBeNull();
  });

  it("changes nothing else about the card: status, rent, vacancy", async () => {
    const ctx = await world([{ moveOut: "2026-11-15" }]);
    const { portions, rows, tenancies } = await getSnapshot(ctx);
    for (const month of [{ year: 2026, month: 9 }, OCT, { year: 2026, month: 11 }, { year: 2026, month: 12 }]) {
      const without = deriveMonthView(rows, portions, month, tenancies);
      const withDay = deriveMonthView(rows, portions, month, tenancies, [], undefined, "2026-10-06");
      expect(withDay.cards.map((c) => ({ ...c, tenancy: null }))).toEqual(without.cards.map((c) => ({ ...c, tenancy: null })));
      expect({ ...withDay, cards: [] }).toEqual({ ...without, cards: [] });
    }
  });

  it("is what the real month screen builds: getMonthView and the window carry the day", async () => {
    const ctx = await world([{ moveOut: "2027-03-15" }]);
    const early = new Date("2026-10-06T06:00:00Z");
    expect(card(await getMonthView(ctx, OCT, { now: early })).tenancy).not.toBeNull();
    expect(card(await getMonthView(ctx, OCT, { now: new Date("2027-03-15T06:00:00Z") })).tenancy).toBeNull();
    const snapshot = await getSnapshot(ctx);
    expect(card(windowViews({ ...snapshot, today: "2026-10-06" }, ["2026-10"])["2026-10"]).tenancy).not.toBeNull();
    expect(card(windowViews(snapshot, ["2026-10"])["2026-10"]).tenancy).toBeNull();
  });

  it("does not give details to a leaving tenant the Schedule does not name", async () => {
    const ctx = await world([{ id: "t-f", tenant: "Farid", moveIn: "2026-10-01", moveOut: "2027-03-15" }]);
    const { portions, rows, tenancies } = await getSnapshot(ctx);
    expect(card(deriveMonthView(rows, portions, OCT, tenancies, [], undefined, "2026-10-06")).tenancy).toBeNull();
  });
});

// A small seeded generator, so a failure can be repeated.
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}
const DAYS = ["2026-01-15", "2026-08-20", "2026-09-10", "2026-10-01", "2026-10-20", "2026-11-15", "2026-12-31", "2027-03-15"];
const MOVE_OUTS = ["", "", "2026-08-31", "2026-10-06", "2026-10-07", "2026-11-15", "2026-12-01", "2027-03-15", "2026-01-14"];

describe("the card has details exactly when the tenant page has a current tenant", () => {
  it("holds in random worlds, for the server card and for the optimistic card", async () => {
    const next = random(20261228);
    for (let round = 0; round < 80; round++) {
      const pick = <T,>(list: readonly T[]) => list[Math.floor(next() * list.length)];
      const rowsOf = Array.from({ length: Math.floor(next() * 4) }, (_, i) => {
        const moveIn = pick(DAYS);
        return { id: `t-${i}`, tenant: pick(["Asha", "Asha", "Farid", " asha "]), moveIn, moveOut: pick(MOVE_OUTS), updatedAt: `2026-01-0${i + 1}T05:00:00.000Z` };
      });
      const ctx = await world(rowsOf);
      const now = new Date(`${pick(["2026-10-06", "2026-10-07", "2026-11-15", "2026-12-02", "2027-03-14", "2027-03-15"])}T06:00:00Z`);
      const today = todayIso(now);
      const label = JSON.stringify({ round, rowsOf, today });
      const { portions, rows, tenancies } = await getSnapshot(ctx);
      const page = await getPortionTenants(ctx, "p1", { now });
      for (const month of [{ year: 2026, month: 9 }, OCT, { year: 2026, month: 11 }, { year: 2027, month: 2 }]) {
        const view = deriveMonthView(rows, portions, month, tenancies, [], undefined, today);
        const c = card(view);
        if (c.status === "vacant") {
          expect(c.tenancy, label).toBeNull();
          continue;
        }
        expect(c.tenancy !== null, `${label} ${month.month}`).toBe(page.current !== null);
        // the optimistic card of a change on it keeps or drops the details as the server's card of the changed month does
        if (c.status === "pending" && c.next) {
          const opt = applyChange(c, { kind: "log", portionId: "p1", amount: c.next.suggestedAmount });
          expect(opt.tenancy !== null, `${label} log`).toBe(c.tenancy !== null);
        }
        if (c.status === "paid") {
          const opt = applyChange(c, { kind: "undo", portionId: "p1" });
          expect(opt.tenancy !== null, `${label} undo`).toBe(c.tenancy !== null);
        }
      }
    }
  });
});
