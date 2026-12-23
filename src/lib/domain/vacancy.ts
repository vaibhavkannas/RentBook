import { isWithdrawn, pastTenancies, sameTenantName, type Tenancy } from "./tenancy";
import type { PortionEntry, ScheduleRow, Vacancy, YearMonth } from "./types";
import { addMonths, compareYm, isValidIsoDay, ymKey } from "./year-month";

/**
 * Whether a portion has a tenant in a month, from the Schedule and the Tenants tab. The Schedule is what the owner
 * keeps; a move-out date in the Tenants tab only says when the tenant left, so a portion is vacant only when the Schedule
 * has stopped naming a tenant for it AND the Tenants tab says the last one moved out.
 *
 * - `occupied`: the month has an entry, or the portion is let as far as the Sheet says (the month is due).
 * - `never`: no entry in any earlier month. The portion has never had a tenant (a card "needs a tenant").
 * - `vacant`: the last tenant moved out `since` that day, on or before the 1st of the month, and no tenancy with no move-out
 *   has started by the month. A tenancy that starts later leaves the months before its move-in month vacant.
 */
export type Occupancy =
  | { state: "occupied" }
  | { state: "never" }
  | { state: "vacant"; since: string; previousTenant: string };

/** The portion's latest entry, with the month it is in, optionally only from months strictly before `before`. A month's lower row wins. */
export function latestEntryRow(
  rows: ScheduleRow[],
  portionId: string,
  before?: YearMonth,
): { month: YearMonth; entry: PortionEntry } | null {
  let best: ScheduleRow | null = null;
  for (const row of rows) {
    if ((before && compareYm(row.month, before) >= 0) || !row.entries.get(portionId)) continue;
    if (
      !best ||
      compareYm(row.month, best.month) > 0 ||
      (compareYm(row.month, best.month) === 0 && row.rowNumber > best.rowNumber)
    ) {
      best = row;
    }
  }
  const entry = best?.entries.get(portionId);
  return best && entry ? { month: best.month, entry } : null;
}

/** The month a YYYY-MM-DD day is in. */
export const monthOfDay = (day: string): YearMonth => {
  const [year, month] = day.split("-").map(Number);
  return { year, month };
};

/**
 * The first month a move-out leaves vacant: the month of the day when it is the 1st (the tenant did not live there
 * that month), and the month after otherwise (the tenant lived there after the 1st, so that month is still due).
 */
export function firstVacantMonth(moveOut: string): YearMonth {
  const month = monthOfDay(moveOut);
  return moveOut.endsWith("-01") ? month : addMonths(month, 1);
}

/**
 * Whether a tenancy starts in a month after `month`: the whole of the month of the move-in belongs to it, whatever the day. A
 * Move-in that is blank or not a real day never starts later: a move-out recorded without details leaves it blank, and
 * clearing that row's Move-out is how the owner takes the move-out back, so it must end the vacancy of every month (and not
 * hide rent). With no month to compare, nothing starts later.
 */
const startsAfter = (t: Tenancy, month?: YearMonth): boolean =>
  month !== undefined && isValidIsoDay(t.moveIn) && compareYm(monthOfDay(t.moveIn), month) > 0;

/**
 * The tenant the Schedule last named for the portion, and the day they moved out, when the Tenants tab says they did and
 * nothing since says they stayed. Null when there is no such tenant:
 * - no entry (before `before`, when given),
 * - the portion has a tenancy with no move-out that has started by `before` (any such tenancy, when `before` is not given),
 * - no past tenancy of the portion for that tenant name has a move-out that is a real day ("soon" says nothing), or
 * - rent was logged in a month after the one the tenant moved out in: the Sheet says they stayed.
 * A stay that starts after `before` says nothing of that month: a tenant who comes back later and leaves again still left the
 * first time. (A move-out typed before its own move-in is not such a stay; it is read by its move-out.) A tenancy that never began
 * (its New tenant was undone, see `isWithdrawn`) says nothing at all: the tenant it names neither came nor left.
 */
function leaver(
  rows: ScheduleRow[],
  tenancies: Tenancy[],
  portionId: string,
  before?: YearMonth,
): { tenant: string; moveOut: string } | null {
  const last = latestEntryRow(rows, portionId, before);
  if (!last) return null;
  if (tenancies.some((t) => t.portionId === portionId && t.moveOut === "" && !startsAfter(t, before))) return null;
  const left = pastTenancies(tenancies, portionId).find(
    (t) =>
      isValidIsoDay(t.moveOut) &&
      !isWithdrawn(t) &&
      sameTenantName(t.tenant, last.entry.tenant) &&
      !(startsAfter(t, before) && t.moveOut >= t.moveIn),
  );
  if (!left) return null;
  if (compareYm(last.month, monthOfDay(left.moveOut)) > 0) return null;
  return { tenant: last.entry.tenant, moveOut: left.moveOut };
}

/** Whether the portion has a tenant in `month`. See `Occupancy`. */
export function occupancyFor(
  rows: ScheduleRow[],
  tenancies: Tenancy[],
  portionId: string,
  month: YearMonth,
): Occupancy {
  if (rows.some((row) => compareYm(row.month, month) === 0 && row.entries.get(portionId))) {
    return { state: "occupied" };
  }
  return occupancyWithoutEntry(rows, tenancies, portionId, month);
}

/** Whether the portion has a tenant in `month` when the month has no entry for it: what it would be if its entry were undone. */
export function occupancyWithoutEntry(
  rows: ScheduleRow[],
  tenancies: Tenancy[],
  portionId: string,
  month: YearMonth,
): Occupancy {
  if (!latestEntryRow(rows, portionId, month)) return { state: "never" };
  const gone = leaver(rows, tenancies, portionId, month);
  // Days are written YYYY-MM-DD, so they compare as text. Moving out on the 1st makes that month vacant.
  if (!gone || gone.moveOut > `${ymKey(month)}-01`) return { state: "occupied" };
  return { state: "vacant", since: gone.moveOut, previousTenant: gone.tenant };
}

/**
 * The portion's latest vacancy, whatever month it is looked at in: since when and who moved out. Null when the portion is
 * not vacant (never had a tenant, has a tenancy with no move-out, even one that starts later, or rent was logged after the
 * move-out). The tenant page uses it.
 */
export function vacancyOf(rows: ScheduleRow[], tenancies: Tenancy[], portionId: string): Vacancy | null {
  const gone = leaver(rows, tenancies, portionId);
  return gone ? { since: gone.moveOut, previousTenant: gone.tenant } : null;
}

/**
 * The latest month in which the portion has an entry for this tenant (their name, ignoring capitals and spaces around it):
 * the last month their rent was logged. Null when the Schedule never names them for the portion.
 */
export function lastRentMonth(rows: ScheduleRow[], portionId: string, tenant: string): YearMonth | null {
  let best: YearMonth | null = null;
  for (const row of rows) {
    const entry = row.entries.get(portionId);
    if (entry && sameTenantName(entry.tenant, tenant) && (!best || compareYm(row.month, best) > 0)) best = row.month;
  }
  return best;
}
