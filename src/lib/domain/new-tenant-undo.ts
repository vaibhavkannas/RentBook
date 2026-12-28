import { isWithdrawn, sameTenantName, type Tenancy } from "./tenancy";
import type { CellToFix, ScheduleRow, YearMonth } from "./types";
import { compareYm, isValidIsoDay, ymKey } from "./year-month";

/**
 * Undoing a New tenant's first payment takes back what that payment did to the Tenants tab. This module holds the ONE decision
 * about it, `decideUndo`: for every row of the portion, withdraw (the tenant never came: Move-out becomes the day before Move-in),
 * reopen (the tenant before them did not leave) or leave. The server writes what it says (takeBackNewTenant), the month card says
 * what it will do (the undo sentence) and the month screen shows it before the page loads again (withoutUndoneTenant), all from
 * this one function, so they cannot disagree.
 *
 * The rule, in short:
 * - A row the undone request added itself (it carries the request's own stamp, or the Tenancy Log's Added row of that request) is
 *   always withdrawn, whatever else is true.
 * - A row the request closed is opened again, unless a row stays open beside it.
 * - A tenant who never came (no other payment of that name in the Schedule, and every payment of the portion can be read) also
 *   loses the rows added after the payment: open rows saved after it, and rows the Tenancy Log says were added after it. Rows that
 *   were on file before the payment, or typed by hand, are left alone.
 * Only the requests since the last Undone row of the month and portion count: an earlier, already undone attempt says nothing.
 */

/** The Payments Log row of a payment that may have been a New tenant (see `requestsSince`). */
export type ClosingRequest = { savedAt: string; loggedBy: string; dateReceived: string };

/** The same row, with the tenant it was for. */
export type NewTenantRequest = ClosingRequest & { tenant: string };

/** One line of the Payments Log, as far as the undo cares. */
export type PaymentLogLine = {
  savedAt: string;
  month: string;
  portion: string;
  tenant: string;
  count: unknown;
  dateReceived: string;
  loggedBy: string;
  action: string;
};

/** The rows of the Tenancy Log the undo reads: the Added and Closed ones. */
export type UndoLogItem = { savedAt: string; tenancyId: string; action: string | null; newValue: string | number; changedBy: string };

/** What the month screen needs to know of the two logs. */
export type UndoFacts = { payments: readonly PaymentLogLine[]; tenancyLog: readonly UndoLogItem[] };
export const NO_UNDO_FACTS: UndoFacts = { payments: [], tenancyLog: [] };

/**
 * The day a tenancy ends when a new tenant starts on `newMoveIn`: that day, but never before
 * the old tenancy's own move-in date. An old move-in that is not a real day (typed by hand) is ignored.
 */
export function closingDay(previousMoveIn: string, newMoveIn: string): string {
  return isValidIsoDay(previousMoveIn) && previousMoveIn > newMoveIn ? previousMoveIn : newMoveIn;
}

/** The portion's closed tenancies last written at the moment and by the person of the request, whatever closed them. */
export function stampedClosings(tenancies: readonly Tenancy[], portionId: string, request: ClosingRequest): Tenancy[] {
  return tenancies.filter(
    (t) =>
      t.portionId === portionId &&
      t.moveOut !== "" &&
      request.savedAt !== "" &&
      t.updatedAt === request.savedAt &&
      t.updatedBy === request.loggedBy,
  );
}

/**
 * The portion's closed tenancies that a New tenant request closed: the ones stamped with the moment and person of that
 * request's Payments Log row AND closed on the day that request closes on (`closingDay`: `closesOn`, or the tenancy's own later
 * move-in day). A move-out the owner recorded, an edit, or a row typed by hand never carries all three.
 */
export function closedByRequest(
  tenancies: readonly Tenancy[],
  portionId: string,
  request: ClosingRequest,
  closesOn: string = request.dateReceived,
): Tenancy[] {
  if (closesOn === "") return [];
  return stampedClosings(tenancies, portionId, request).filter((t) => t.moveOut === closingDay(t.moveIn, closesOn));
}

/**
 * The Logged and Edited payment 1 rows of the Payments Log for this portion and month that may have made the entry, newest first,
 * back to (not including) the newest Undone row of that month and portion: an attempt that was undone says nothing of the one now.
 * `lines` are oldest first, as the tab holds them. They can name different tenants (a New tenant entered over another).
 */
export function requestsSince(lines: readonly PaymentLogLine[], portionName: string, month: YearMonth): NewTenantRequest[] {
  const found: NewTenantRequest[] = [];
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (line.month !== ymKey(month) || line.portion !== portionName) continue;
    if (line.action === "Undone") break;
    if ((line.action === "Logged" || line.action === "Edited") && line.count === 1) {
      found.push({ savedAt: line.savedAt, loggedBy: line.loggedBy, tenant: line.tenant, dateReceived: line.dateReceived });
    }
  }
  return found;
}

/** The time of a stamp written by this app (an ISO time), or null: a day typed by hand, a serial number or a word says nothing. */
export function stampTime(stamp: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(stamp)) return null;
  const time = Date.parse(stamp);
  return Number.isNaN(time) ? null : time;
}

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

export type UndoDecision = { withdraw: Tenancy[]; reopen: Tenancy[] };

export type UndoFacing = {
  rows: readonly ScheduleRow[];
  month: YearMonth;
  portionId: string;
  /** The tenant of the payment being undone. */
  tenant: string;
  tenancies: readonly Tenancy[];
  /** `requestsSince` for the month and portion. */
  requests: readonly NewTenantRequest[];
  tenancyLog: readonly UndoLogItem[];
  cellsToFix?: readonly CellToFix[];
};

/** The decision for every row of the portion that is not left alone. See the top of this file. */
export function decideUndo(f: UndoFacing): UndoDecision {
  const requests = f.requests.filter((request) => request.savedAt !== "");
  const none: UndoDecision = { withdraw: [], reopen: [] };
  if (requests.length === 0) return none;
  const mine = f.tenancies.filter((t) => t.portionId === f.portionId);

  const logged = (action: "Added" | "Closed", t: Tenancy, request: NewTenantRequest) =>
    t.id !== "" &&
    f.tenancyLog.some(
      (item) =>
        item.action === action &&
        item.tenancyId === t.id &&
        item.savedAt === request.savedAt &&
        item.changedBy === request.loggedBy &&
        (action === "Added" || item.newValue === t.moveOut),
    );
  /** An open row that still carries the request's own stamp: nobody has saved it since. */
  const stamped = (t: Tenancy, request: NewTenantRequest) =>
    t.moveOut === "" && sameTenantName(t.tenant, request.tenant) && t.updatedAt === request.savedAt && t.updatedBy === request.loggedBy;

  const added = new Set<Tenancy>();
  const closed = new Set<Tenancy>();
  for (const request of requests) {
    const own = mine.filter(
      (t) =>
        sameTenantName(t.tenant, request.tenant) &&
        isValidIsoDay(t.moveIn) &&
        !isWithdrawn(t) &&
        (stamped(t, request) || (!requests.some((other) => stamped(t, other)) && logged("Added", t, request))),
    );
    for (const t of own) added.add(t);
    const days = [request.dateReceived, ...own.map((t) => t.moveIn)];
    const byDay = new Set(days.flatMap((day) => closedByRequest(mine, f.portionId, request, day)));
    for (const t of stampedClosings(mine, f.portionId, request)) {
      if (byDay.has(t) || logged("Closed", t, request)) closed.add(t);
    }
  }

  // A tenant who never came also loses the rows added after the payment, never the ones on file before it.
  const first = Math.min(...requests.map((request) => stampTime(request.savedAt) ?? Infinity));
  const addedAfter = (t: Tenancy) =>
    f.tenancyLog.some((item) => item.action === "Added" && item.tenancyId === t.id && t.id !== "" && (stampTime(item.savedAt) ?? -Infinity) >= first);
  const neverCame = namesThatNeverCame(f.rows, f.portionId, f.month, [f.tenant, ...requests.map((r) => r.tenant)], f.cellsToFix);
  for (const name of neverCame) {
    for (const t of mine) {
      if (!sameTenantName(t.tenant, name) || !isValidIsoDay(t.moveIn) || isWithdrawn(t)) continue;
      const savedAfter = (stampTime(t.updatedAt) ?? -Infinity) >= first;
      if (t.moveOut === "" ? addedAfter(t) || savedAfter : closed.has(t) && addedAfter(t)) added.add(t);
    }
  }

  // A tenancy the owner has moved out since is not a New tenant's any more: its move-out is a fact.
  const withdraw = [...added].filter((t) => t.moveOut === "" || closed.has(t));
  // Beside another open tenancy (details added later, a row typed by hand) nothing is opened.
  const stillOpen = mine.some((t) => t.moveOut === "" && !withdraw.includes(t));
  return { withdraw, reopen: stillOpen ? [] : [...closed].filter((t) => !added.has(t)) };
}
