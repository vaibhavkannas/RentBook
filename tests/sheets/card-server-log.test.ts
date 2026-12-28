import { describe, expect, it } from "vitest";
import { deriveMonthView } from "@/lib/domain/month-view";
import type { YearMonth } from "@/lib/domain/types";
import { loadSnapshot, logPayment, type SheetsContext } from "@/lib/sheets/service";
import { FakeGateway } from "../support/fake-gateway";
import { SCHEDULE_HEADERS, scheduleRow, settingsGridWithActive, TOTAL_HEADER, type Entry } from "../support/fixtures";

// What the card of a month says about logging it (its logBlockedReason) and what the server does to a plain Log payment must
// agree, for every month, whatever rows and entries the Schedule has: the card offers nothing the server will refuse for the two
// reasons the card knows (a later payment of the same tenant, and a month with no row of its own above later ones).

const OPTIONS = { now: new Date("2026-12-02T10:00:00Z"), loggedBy: "owner@example.com", retryDelayMs: 0 };
const MONTHS = ["Jul-26", "Aug-26", "Sep-26", "Oct-26", "Nov-26", "Dec-26"];

/** A small deterministic generator, so a failing case can be replayed. */
function random(seed: number) {
  let state = seed;
  return () => (state = (state * 1664525 + 1013904223) % 4294967296) / 4294967296;
}

type Plan = { rows: boolean[]; entries: Array<Entry>; shuffle: number[] };

function plan(next: () => number): Plan {
  const rows = MONTHS.map(() => next() < 0.7);
  rows[0] = true;
  let count = 1 + Math.floor(next() * 3);
  const entries = MONTHS.map((): Entry => {
    const roll = next();
    if (roll < 0.35) return null;
    if (roll < 0.5) return ["Bala", 1 + Math.floor(next() * 4), 9000];
    count += Math.floor(next() * 2);
    return ["Asha", count, 12700];
  });
  // Half the Schedules have their month rows out of date order, which the Sheet allows: the server goes by the last row.
  const shuffle = MONTHS.map((_, i) => i);
  if (next() < 0.5) for (let i = shuffle.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [shuffle[i], shuffle[j]] = [shuffle[j], shuffle[i]]; }
  return { rows, entries, shuffle };
}

function world({ rows, entries, shuffle }: Plan) {
  const settings = settingsGridWithActive({});
  settings[1][5] = 7;
  settings[1][6] = 5;
  const present = shuffle.flatMap((i) => (rows[i] ? [{ month: MONTHS[i], entry: entries[i], at: i }] : []));
  const lines = present.map(({ month, entry, at }, i) => scheduleRow(month, [entry, ["Dev", at + 1, 9000], null, null, null], i + 2));
  const gateway = new FakeGateway({ Schedule: [SCHEDULE_HEADERS, ...lines], Settings: settings });
  return { gateway, scheduleTab: "Schedule", totalHeader: TOTAL_HEADER as string | null } satisfies SheetsContext;
}

const monthOf = (title: string): YearMonth => ({ year: 2026, month: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(title.slice(0, 3)) + 1 });

describe("the card and the server agree on which months a plain log is refused", () => {
  it("for a few hundred Schedules with gaps, missing rows and typed numbers", async () => {
    const next = random(7);
    let blocked = 0;
    let offered = 0;
    for (let round = 0; round < 40; round++) {
      const spec = plan(next);
      for (const title of MONTHS) {
        const ctx = world(spec);
        const month = monthOf(title);
        const { rows, portions, tenancies, cellsToFix } = await loadSnapshot(ctx);
        const card = deriveMonthView(rows, portions, month, tenancies, cellsToFix).cards.find((c) => c.portionId === "p1")!;
        if (card.status !== "pending") continue;
        const last = rows[rows.length - 1].month;
        // beyond the month after the last row the server asks for the months in between, which the card does not know to say
        if ((month.year - last.year) * 12 + month.month - last.month > 1) continue;
        let refused: string | null = null;
        try {
          await logPayment(ctx, { month, portionId: "p1", amount: 12700, dateReceived: "2026-12-02" }, OPTIONS);
        } catch (error) {
          refused = (error as Error).message;
        }
        const cardSays = card.logBlockedReason ?? null;
        if (cardSays !== null) blocked++;
        else offered++;
        expect({ round, title, refused: refused !== null && /Later months have entries|Can't add/.test(refused) ? refused : null }, JSON.stringify(spec)).toEqual({
          round,
          title,
          refused: cardSays,
        });
      }
    }
    expect(blocked).toBeGreaterThan(20);
    expect(offered).toBeGreaterThan(20);
  });
});
