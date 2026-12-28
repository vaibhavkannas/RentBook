import { sameTenantName } from "./tenancy";
import type { CellToFix, ScheduleRow, YearMonth } from "./types";
import { compareYm } from "./year-month";

/**
 * When a New tenant's first payment is undone, the tenant it named may never have come: then the rows of the Tenants tab that
 * carry their name are taken back too (see takeBackNewTenant in sheets/tenancy-writes.ts). This is the one rule that says so, used by
 * the server, the card's undo sentence and the month screen's own picture of the undo, so they cannot drift apart.
 */

/** Whether the Schedule names `tenant` for the portion in any month other than `month`, the month being undone. */
export function namedInOtherMonth(rows: readonly ScheduleRow[], portionId: string, tenant: string, month: YearMonth): boolean {
  return rows.some((row) => compareYm(row.month, month) !== 0 && sameTenantName(row.entries.get(portionId)?.tenant ?? "", tenant));
}

/**
 * Which of `names` never came: the Schedule holds no other payment of that name in the portion. Nobody is said to have never
 * come while a Count or Amount of the portion cannot be read (a payment typed as text may be theirs): then none is.
 */
export function namesThatNeverCame(
  rows: readonly ScheduleRow[],
  portionId: string,
  month: YearMonth,
  names: readonly string[],
  cellsToFix: readonly CellToFix[] = [],
): string[] {
  if (cellsToFix.some((item) => item.portionId === portionId)) return [];
  return names.filter(
    (name, at) =>
      name.trim() !== "" &&
      names.findIndex((other) => sameTenantName(other, name)) === at &&
      !namedInOtherMonth(rows, portionId, name, month),
  );
}

/**
 * Whether undoing this payment takes back details on file for its tenant, as far as the card can tell: a first payment of a
 * tenant the Schedule names nowhere else, and the card has details for them.
 */
export function undoTakesDetailsBack(
  rows: readonly ScheduleRow[],
  portionId: string,
  month: YearMonth,
  entry: { tenant: string; count: number },
  hasDetails: boolean,
  cellsToFix: readonly CellToFix[] = [],
): boolean {
  return hasDetails && entry.count === 1 && namesThatNeverCame(rows, portionId, month, [entry.tenant], cellsToFix).length > 0;
}
