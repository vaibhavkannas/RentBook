import { describe, expect, it } from "vitest";
import { deriveMonthView } from "@/lib/domain/month-view";
import type { MonthView, PortionCard } from "@/lib/domain/types";
import { addMonths, ymKey } from "@/lib/domain/year-month";
import { AppError } from "@/lib/errors";
import { applyOverlay, beginWrite, type Change } from "@/lib/optimistic";
import { loadSnapshot, logPayment, undoPayment, type SheetsContext } from "@/lib/sheets/service";
import { moveOutWithoutDetails, saveTenancy } from "@/lib/sheets/tenancy-service";
import { FakeGateway } from "../support/fake-gateway";
import { baseSchedule, monthCell, PORTIONS, scheduleRow, seededSettingsGrid, TOTAL_HEADER, type Entry } from "../support/fixtures";

// What the month screen shows while a change is on its way must be what the server derives once it is saved. Every change here is
// made twice: on the view, by the overlay, and in an in-memory Sheet, by the service the app writes with.
//
// Not compared: the tenancy chip (a New tenant's details are not on the card until the page loads again). One difference is
// known and accepted, because only the Payments Log can tell it: undoing the first payment of a New tenant whose rent was
// received on the 1st or before opens the tenancy it closed again, so the server shows the earlier tenant pending where the
// overlay shows the portion vacant until the page has loaded. The worlds below receive rent on the 3rd.

const OCT = { year: 2026, month: 10 };
const KEY = ymKey(OCT);

const context = (schedule = baseSchedule(), settings = seededSettingsGrid()): SheetsContext => ({
  gateway: new FakeGateway({ Schedule: schedule, Settings: settings }),
  scheduleTab: "Schedule",
  totalHeader: TOTAL_HEADER,
});
const october = async (ctx: SheetsContext): Promise<MonthView> => {
  const snapshot = await loadSnapshot(ctx);
  return deriveMonthView(snapshot.rows, snapshot.portions, OCT, snapshot.tenancies);
};
const stamp = (day: string) => ({ now: new Date(`${day}T10:00:00Z`), loggedBy: "owner@example.com", retryDelayMs: 0 });
const cardOf = (view: MonthView, id: string) => view.cards.find((card) => card.portionId === id);

/** The change, saved as the sheets save it: checked against the entry on the card the person saw. `details` is the move-in date typed for a New tenant. */
const save = (ctx: SheetsContext, change: Change, seen: PortionCard, details?: string) =>
  change.kind === "undo"
    ? undoPayment(ctx, { month: OCT, portionId: change.portionId, expected: seen.entry! }, stamp("2026-10-04"))
    : logPayment(
        ctx,
        {
          month: OCT,
          portionId: change.portionId,
          amount: change.amount,
          dateReceived: "2026-10-03",
          ...(change.kind === "new-tenant" ? { newTenantName: change.tenant } : {}),
          ...(change.kind === "new-tenant" && details ? { tenancy: { moveIn: details } } : {}),
          ...(seen.entry ? { overwrite: true, expected: seen.entry } : {}),
        },
        stamp("2026-10-03"),
      );

/** What a person can see of a month: every card and the figures. What is next is on the screen only while a card is pending. */
const seen = (view: MonthView) => ({
  received: view.received,
  due: view.due,
  difference: view.difference,
  paidCount: view.paidCount,
  cards: view.cards.map((card) => ({
    id: card.portionId,
    status: card.status,
    entry: card.entry,
    next: card.status === "pending" ? card.next : null,
    rentReference: card.rentReference,
    rentDifference: card.rentDifference,
    undoBlockedReason: card.undoBlockedReason,
    logBlockedReason: card.logBlockedReason,
    vacancy: card.vacancy,
  })),
});

/** The month as the overlay shows it with the change on its way, and as the server shows it once it is saved. */
async function both(ctx: SheetsContext, change: Change, details?: string) {
  const before = await october(ctx);
  const shown = applyOverlay(before, beginWrite({}, KEY, change), KEY);
  await save(ctx, change, cardOf(before, change.portionId)!, details);
  return { shown: seen(shown), server: seen(await october(ctx)) };
}

describe("a change on its way looks as the server will show it", () => {
  it("a new tenant on a let portion makes the new amount the rent that is due", async () => {
    const { shown, server } = await both(context(), { kind: "new-tenant", portionId: "p1", tenant: "Zara", amount: 6000 });
    expect(shown.due).toBe(33435);
    expect(shown).toEqual(server);
  });

  it("an edit of the first payment of a cycle is the rent of the cycle, never more or less than it", async () => {
    const ctx = context();
    await both(ctx, { kind: "log", portionId: "p2", amount: 13335 });
    const { shown, server } = await both(ctx, { kind: "edit", portionId: "p2", amount: 13400 });
    expect(shown.cards[1].rentDifference).toBe(0);
    expect(shown).toEqual(server);
  });

  it("an undo of a mistyped hike suggests the hike again, not the mistake", async () => {
    const ctx = context();
    await both(ctx, { kind: "log", portionId: "p2", amount: 1333 });
    const { shown, server } = await both(ctx, { kind: "undo", portionId: "p2" });
    expect(shown.cards[1].next).toMatchObject({ suggestedAmount: 13335, previousAmount: 12700, startsNewCycle: true });
    expect(shown).toEqual(server);
  });

  it("an undo of a new tenant in a vacant portion leaves it vacant, with nothing due", async () => {
    const ctx = context();
    await moveOutWithoutDetails(ctx, { portionId: "p1", tenant: "Asha", moveOut: "2026-09-20" }, { now: new Date("2026-09-20T10:00:00Z"), updatedBy: "owner@example.com" });
    await both(ctx, { kind: "new-tenant", portionId: "p1", tenant: "Zara", amount: 6000 });
    const { shown, server } = await both(ctx, { kind: "undo", portionId: "p1" });
    expect(shown.cards[0]).toMatchObject({ status: "vacant", vacancy: { since: "2026-09-20", previousTenant: "Asha" } });
    expect(shown).toEqual(server);
  });

  it.each(["2026-10-01", "2026-10-03"])("an undo of a new tenant with details (moved in %s) in a vacant portion leaves it vacant", async (moveIn) => {
    const ctx = context();
    await moveOutWithoutDetails(ctx, { portionId: "p1", tenant: "Asha", moveOut: "2026-09-20" }, { now: new Date("2026-09-20T10:00:00Z"), updatedBy: "owner@example.com" });
    await both(ctx, { kind: "new-tenant", portionId: "p1", tenant: "Zara", amount: 6000 }, moveIn);
    const { shown, server } = await both(ctx, { kind: "undo", portionId: "p1" });
    expect(shown.cards[0]).toMatchObject({ status: "vacant", vacancy: { since: "2026-09-20", previousTenant: "Asha" } });
    expect(shown).toEqual(server);
  });

  it.each(["2026-10-01", "2026-10-03"])("an undo of a new tenant with details (moved in %s) who replaced one with details makes the earlier tenant's rent due again", async (moveIn) => {
    const ctx = context();
    await saveTenancy(ctx, { portionId: "p1", tenant: "Asha", fields: { moveIn: "2026-07-01" } }, { now: new Date("2026-07-01T10:00:00Z"), updatedBy: "owner@example.com" });
    await both(ctx, { kind: "new-tenant", portionId: "p1", tenant: "Zara", amount: 6000 }, moveIn);
    const { shown, server } = await both(ctx, { kind: "undo", portionId: "p1" });
    expect(shown.cards[0]).toMatchObject({ status: "pending", next: { tenant: "Asha" } });
    expect(shown).toEqual(server);
  });

  it("a month logged behind a later one of someone else cannot be undone, from the start", async () => {
    const schedule = baseSchedule();
    schedule.push(scheduleRow(monthCell("text", 2026, 10), [null, null, null, null, null], 6));
    schedule.push(scheduleRow(monthCell("text", 2026, 11), [["Dev", 1, 6000], null, null, null, null], 7));
    const { shown, server } = await both(context(schedule), { kind: "log", portionId: "p1", amount: 5450 });
    expect(shown.cards[0].undoBlockedReason).not.toBeNull();
    expect(shown).toEqual(server);
  });
});

describe("over generated Sheets", () => {
  it("shows what the server derives after any log, edit, undo or new tenant, and after a second change before the page has loaded", async () => {
    let seed = 11;
    const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
    const compared: Record<string, number> = {};

    /** A change a person can start from this card, or null when it offers none. */
    const changeFor = (card: PortionCard): Change | null => {
      const { portionId, entry } = card;
      const amount = 5000 + Math.floor(random() * 200) * 5;
      const kinds: Change["kind"][] = [
        ...(card.status === "paid" ? (["edit"] as const) : []),
        ...(card.status === "paid" && card.undoBlockedReason === null ? (["undo"] as const) : []),
        ...(card.status === "pending" && !card.logBlockedReason ? (["log"] as const) : []),
        ...(card.inactive ? [] : (["new-tenant"] as const)),
      ];
      if (kinds.length === 0) return null;
      const kind = pick(kinds);
      if (kind === "undo") return { kind, portionId };
      if (kind === "new-tenant") return { kind, portionId, tenant: pick(["Zara", "Asha", "Bala"]), amount };
      return kind === "edit" ? { kind, portionId, amount, entry: entry! } : { kind, portionId, amount };
    };

    for (let world = 0; world < 300; world++) {
      const settings = seededSettingsGrid();
      for (const row of settings.slice(1)) {
        row[5] = pick([1, 2, 3, 11, ""]);
        row[6] = pick([0, 5, 7.5]);
        if (random() < 0.1) row[7] = "no";
      }
      const schedule: unknown[][] = baseSchedule().slice(0, 3);
      const tenants = PORTIONS.map(() => ({ name: pick(["Asha", "Bala"]), count: 1 + Math.floor(random() * 3), amount: 5000 + Math.floor(random() * 90) * 10 }));
      const months = 2 + Math.floor(random() * 5);
      for (let at = 0; at < months; at++) {
        const month = addMonths(OCT, at - 4);
        const entries = tenants.map((tenant, index): Entry => {
          if (random() < 0.2) return null;
          const cycle = settings[index + 1][5];
          tenant.count = typeof cycle === "number" && tenant.count >= cycle ? 1 : tenant.count + 1;
          if (random() < 0.1) Object.assign(tenant, { name: pick(["Asha", "Bala", "Dev"]), count: 1 });
          if (random() < 0.2) tenant.amount += 100;
          return [tenant.name, tenant.count, tenant.amount];
        });
        schedule.push(scheduleRow(monthCell("text", month.year, month.month), entries, schedule.length + 1));
      }
      const ctx = context(schedule, settings);
      let left: string | null = null;
      if (random() < 0.4) {
        const portionId = pick(["p1", "p2", "p3"]);
        const tenant = (await loadSnapshot(ctx)).rows.filter((row) => row.entries.get(portionId)).at(-1)?.entries.get(portionId)?.tenant;
        left = portionId;
        // Refused for a switched-off portion: then the portion stays let.
        if (tenant) await moveOutWithoutDetails(ctx, { portionId, tenant, moveOut: "2026-08-20" }, { now: new Date("2026-09-01T10:00:00Z"), updatedBy: "owner@example.com" }).catch(() => {});
      }

      for (let step = 0; step < 3; step++) {
        const loaded = await october(ctx);
        if (loaded.cards.length === 0) break;
        const { portionId } = (random() < 0.5 && left !== null && cardOf(loaded, left)) || pick(loaded.cards);
        let shown = loaded;
        const kinds: string[] = [];
        // The second change is started from the card the overlay shows, and lies over the same loaded view as the first did.
        for (let turn = 0; turn < 2; turn++) {
          const card = cardOf(shown, portionId);
          const change = card && changeFor(card);
          if (!card || !change) break;
          kinds.push(change.kind);
          try {
            await save(ctx, change, card, random() < 0.5 ? pick(["2026-10-01", "2026-10-03", "2026-10-20"]) : undefined);
          } catch (error) {
            // The service may refuse a change; the overlay is then rolled back, so there is nothing to compare.
            if (!(error instanceof AppError)) throw error;
            break;
          }
          shown = applyOverlay(loaded, beginWrite({}, KEY, change), KEY);
          expect(seen(shown), `world ${world}, ${portionId}: ${kinds.join(", then ")}`).toEqual(seen(await october(ctx)));
          const name = kinds.join("+");
          compared[name] = (compared[name] ?? 0) + 1;
        }
      }
    }
    // Every kind of change, and the pairs a quick second tap makes, was compared many times.
    for (const name of ["log", "edit", "undo", "new-tenant", "log+edit", "log+undo", "undo+log", "new-tenant+edit", "new-tenant+undo", "edit+undo"]) {
      expect(compared[name], name).toBeGreaterThan(10);
    }
  }, 120_000);
});
