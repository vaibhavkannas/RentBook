import { describe, expect, it } from "vitest";
import { currentTenancy, isWithdrawn, pastTenancies, sameTenantName, withdrawnMoveOut, type Tenancy } from "@/lib/domain/tenancy";
import type { ScheduleRow, YearMonth } from "@/lib/domain/types";
import { latestEntryRow, monthOfDay, occupancyFor, vacancyOf, type Occupancy } from "@/lib/domain/vacancy";
import { addMonths, compareYm, isValidIsoDay, ymKey } from "@/lib/domain/year-month";
import { type Entry, parsedRows, tenancyRow } from "../support/fixtures";

// The rule before an open tenancy was read from its own move-in month, kept as the oracle: any open tenancy ended the vacancy
// of every month. The rule now must give the same answer wherever no tenancy starts after the month asked about, and elsewhere
// the answer the old rule gives when the stays that had not begun are taken away. A tenancy whose New tenant was undone (closed on
// the day before its own move-in, which nothing wrote before) says nothing, so the old rule is asked without those rows.

function oldLeaver(rows: ScheduleRow[], tenancies: Tenancy[], portionId: string, before?: YearMonth) {
  const last = latestEntryRow(rows, portionId, before);
  if (!last || currentTenancy(tenancies, portionId)) return null;
  const left = pastTenancies(tenancies, portionId).find(
    (t) => isValidIsoDay(t.moveOut) && sameTenantName(t.tenant, last.entry.tenant),
  );
  if (!left || compareYm(last.month, monthOfDay(left.moveOut)) > 0) return null;
  return { tenant: last.entry.tenant, moveOut: left.moveOut };
}

function oldOccupancy(rows: ScheduleRow[], tenancies: Tenancy[], portionId: string, month: YearMonth): Occupancy {
  if (rows.some((row) => compareYm(row.month, month) === 0 && row.entries.get(portionId))) return { state: "occupied" };
  if (!latestEntryRow(rows, portionId, month)) return { state: "never" };
  const gone = oldLeaver(rows, tenancies, portionId, month);
  if (!gone || gone.moveOut > `${ymKey(month)}-01`) return { state: "occupied" };
  return { state: "vacant", since: gone.moveOut, previousTenant: gone.tenant };
}

/** A small seeded generator: the same seed always makes the same case. */
function seeded(seed: number) {
  let state = (seed * 2654435761) >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  return {
    chance: (p: number) => next() < p,
    int: (low: number, high: number) => low + Math.floor(next() * (high - low + 1)),
    pick: <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)],
  };
}

const START: YearMonth = { year: 2026, month: 6 };
const MONTHS = Array.from({ length: 14 }, (_, index) => addMonths(START, index));

function generate(seed: number) {
  const r = seeded(seed);
  const day = () => `${ymKey(addMonths(START, r.int(-2, 13)))}-${r.pick(["01", "02", "15", "28"])}`;
  const name = () => r.pick(["Asha", "Asha", " ASHA ", "Hari"]);
  const rows = parsedRows(
    ...MONTHS.filter(() => r.chance(0.8)).map((m): [number, number, Entry[]] => [
      m.year,
      m.month,
      [r.chance(0.3) ? [name().trim(), 1, 5000] : null, r.chance(0.3) ? [name().trim(), 1, 6000] : null],
    ]),
  );
  const tenancies = Array.from({ length: r.int(0, 5) }, (_, index) =>
    tenancyRow({
      rowNumber: index + 2,
      id: `t-${index}`,
      portionId: r.pick(["p1", "p1", "p2"]),
      tenant: name(),
      moveIn: r.chance(0.15) ? r.pick(["", "soon", "2026-02-30"]) : day(),
      moveOut: r.chance(0.35) ? "" : r.chance(0.1) ? "soon" : day(),
    }),
  ).map((t) => (isValidIsoDay(t.moveIn) && r.chance(0.1) ? { ...t, moveOut: withdrawnMoveOut(t.moveIn) } : t));
  return { rows, tenancies };
}

describe("the vacancy rule against the one before it, over generated Schedules and tenancies", () => {
  it("differs only where a stay starts after the month asked about, and then only from let to vacant", () => {
    const seen = { same: 0, sameVacant: 0, openLater: 0, returnedAndLeft: 0, withdrawn: 0 };
    const problems: string[] = [];
    for (let seed = 1; seed <= 3000; seed++) {
      const { rows, tenancies: all } = generate(seed);
      const tenancies = all.filter((t) => !isWithdrawn(t));
      if (tenancies.length < all.length) seen.withdrawn++;
      for (const portionId of ["p1", "p2"]) {
        if (JSON.stringify(vacancyOf(rows, all, portionId)?.since) !== JSON.stringify(oldLeaver(rows, tenancies, portionId)?.moveOut)) {
          problems.push(`${seed} ${portionId} vacancyOf`);
        }
        for (const month of MONTHS) {
          const startsLater = (t: Tenancy) =>
            t.portionId === portionId && isValidIsoDay(t.moveIn) && compareYm(monthOfDay(t.moveIn), month) > 0;
          // a move-out typed before its own move-in is read by the move-out, as before
          const notBegun = (t: Tenancy) => startsLater(t) && (t.moveOut === "" || t.moveOut >= t.moveIn);
          const now = occupancyFor(rows, all, portionId, month);
          const old = oldOccupancy(rows, tenancies, portionId, month);
          const expected = oldOccupancy(rows, tenancies.filter((t) => !notBegun(t)), portionId, month);
          const at = `${seed} ${portionId} ${ymKey(month)}`;
          if (JSON.stringify(now) !== JSON.stringify(expected)) problems.push(`${at} ${now.state}, expected ${expected.state}`);
          if (JSON.stringify(now) === JSON.stringify(old)) {
            seen.same++;
            if (now.state === "vacant") seen.sameVacant++;
            continue;
          }
          if (old.state !== "occupied" || now.state !== "vacant") problems.push(`${at} ${old.state} became ${now.state}`);
          if (tenancies.some((t) => t.moveOut === "" && startsLater(t))) seen.openLater++;
          else if (tenancies.some(notBegun)) seen.returnedAndLeft++;
          else problems.push(`${at} differs with no later stay`);
        }
      }
    }
    expect(problems.slice(0, 10)).toEqual([]);
    // it did not pass by checking nothing
    expect(seen.same).toBeGreaterThan(50_000);
    for (const [what, count] of Object.entries(seen)) expect(count, what).toBeGreaterThan(20);
  }, 60_000);
});
