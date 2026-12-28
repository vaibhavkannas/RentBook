import { nextCount, startsNewCycle, suggestAmount, sumAmounts } from "./rent-rules";
import { formatMonthTitle } from "@/lib/format";
import { currentTenancy, leavingTenancy, sameTenantName, summarize, withdrawnMoveOut, type Tenancy } from "./tenancy";
import type {
  CellToFix,
  MonthView,
  NextPayment,
  PortionCard,
  PortionConfig,
  PortionEntry,
  ScheduleRow,
  YearMonth,
} from "./types";
import { decideUndo, NO_UNDO_FACTS, requestsSince, type UndoDecision, type UndoFacts } from "./new-tenant-undo";
import { latestEntryRow, occupancyFor, occupancyWithoutEntry } from "./vacancy";
import { compareYm } from "./year-month";

/** The entry saved for this month, if any. If a month appears twice, the lower row wins. */
export function findEntryForMonth(
  rows: ScheduleRow[],
  portionId: string,
  month: YearMonth,
): PortionEntry | null {
  const matches = rows.filter(
    (row) => compareYm(row.month, month) === 0 && row.entries.get(portionId),
  );
  return matches.length > 0 ? (matches[matches.length - 1].entries.get(portionId) ?? null) : null;
}

/** The portion's latest entry, optionally only from months strictly before `before`. A month's lower row wins. */
function latestEntry(
  rows: ScheduleRow[],
  portionId: string,
  before?: YearMonth,
): PortionEntry | null {
  return latestEntryRow(rows, portionId, before)?.entry ?? null;
}

/** The most recent entry from a month strictly before `month`. */
export function findPriorEntry(
  rows: ScheduleRow[],
  portionId: string,
  month: YearMonth,
): PortionEntry | null {
  return latestEntry(rows, portionId, month);
}

/** The portion's most recent entry in any month. */
export function findLatestEntry(rows: ScheduleRow[], portionId: string): PortionEntry | null {
  return latestEntry(rows, portionId);
}

export const LATER_ENTRY_REASON =
  "Later months have entries for this portion. Undo those first.";

/** True when a month after `month` has an entry for the portion. */
export function hasLaterEntry(
  rows: ScheduleRow[],
  portionId: string,
  month: YearMonth,
): boolean {
  return rows.some((row) => compareYm(row.month, month) > 0 && row.entries.get(portionId));
}

export const LATER_ENTRY_LOG_REASON =
  "Later months have entries for this portion. Undo those first, newest first, then log this month and log them again.";

/** The tenancies as they would be once `decision` is written: what the month screen shows of an undo before the page loads again. */
export function withoutUndoneTenant(all: Tenancy[], decision: UndoDecision): Tenancy[] {
  return all.map((t) =>
    decision.withdraw.includes(t) ? { ...t, moveOut: withdrawnMoveOut(t.moveIn) } : decision.reopen.includes(t) ? { ...t, moveOut: "" } : t,
  );
}

/**
 * Why a month that has no row of its own in the Schedule cannot be logged when a later month already has one: months are added in
 * order (see ensureMonthRow). Undefined when the month has a row, or none is below it. The server says the same words.
 */
export function missingRowReason(rows: readonly ScheduleRow[], month: YearMonth): string | undefined {
  if (rows.some((row) => compareYm(row.month, month) === 0)) return undefined;
  // The last row of the tab, as the server goes by (a month is only ever added below it), not the latest month.
  const last = rows[rows.length - 1];
  if (last === undefined || compareYm(month, last.month) > 0) return undefined;
  return missingRowMessage(month, last.month);
}

/** "Can't add September 2026: the Schedule already has October 2026 below it. Add the row ...". */
export function missingRowMessage(month: YearMonth, lastMonth: YearMonth): string {
  const title = formatMonthTitle(month);
  return `Can't add ${title}: the Schedule already has ${formatMonthTitle(lastMonth)} below it. Add the row for ${title} in your Sheet, in date order, then try again.`;
}

/** The portion's nearest entry after `month` (a month's lower row wins), or null. */
export function findNextEntry(rows: ScheduleRow[], portionId: string, month: YearMonth): PortionEntry | null {
  let nearest: { row: ScheduleRow; entry: PortionEntry } | null = null;
  for (const row of rows) {
    const entry = row.entries.get(portionId);
    if (!entry || compareYm(row.month, month) <= 0) continue;
    const order = nearest ? compareYm(row.month, nearest.row.month) : -1;
    if (!nearest || order < 0 || (order === 0 && row.rowNumber > nearest.row.rowNumber)) nearest = { row, entry };
  }
  return nearest?.entry ?? null;
}

/**
 * True when the portion's nearest entry after `month` is by `tenant`. That entry already has the payment
 * number that comes after the entry before `month`, so a payment logged in between would repeat it. An entry of someone else in
 * between means the counts do not meet: a new tenant starts again at 1.
 *
 * `fits` is the number the payment in between would get, given only when it continues the tenant's count (not a new tenant, not
 * the start of a new cycle): a later entry with a strictly higher number was typed to fit it, and nothing repeats or runs back.
 */
export function hasLaterEntryOfTenant(
  rows: ScheduleRow[],
  portionId: string,
  month: YearMonth,
  tenant: string,
  fits?: number,
): boolean {
  const later = findNextEntry(rows, portionId, month);
  if (later === null || !sameTenantName(later.tenant, tenant)) return false;
  return fits === undefined || later.count <= fits;
}

/** The portion's entries from months strictly before `before`, newest month first, one per month (a month's lower row wins). */
function entriesBefore(
  rows: ScheduleRow[],
  portionId: string,
  before: YearMonth,
): Array<{ month: YearMonth; entry: PortionEntry }> {
  const byMonth = new Map<number, { month: YearMonth; entry: PortionEntry; rowNumber: number }>();
  for (const row of rows) {
    const entry = row.entries.get(portionId);
    if (!entry || compareYm(row.month, before) >= 0) continue;
    const key = row.month.year * 12 + row.month.month;
    const seen = byMonth.get(key);
    if (!seen || row.rowNumber > seen.rowNumber) byMonth.set(key, { month: row.month, entry, rowNumber: row.rowNumber });
  }
  return [...byMonth.values()].sort((a, b) => compareYm(b.month, a.month));
}

/**
 * The portion's latest entry before `before` (its latest entry of all when no month is given), with the entry that is the first
 * payment of the cycle it is in: the cycle's true rent. An amount agreed for one month, or a rent that was rounded, is only the
 * rent of its own month; the first payment of a cycle is the rent of the whole cycle, so what is suggested next is worked from it.
 *
 * The cycle's first payment is found by walking back from the latest entry through the portion's earlier entries (a month's lower
 * row wins, months with no entry do not matter) while they are the same tenant's, up to and including the entry whose count is 1.
 * The walk also stops at the earliest entry of the tenant's run (a Schedule that starts in the middle of a cycle, or a change of
 * tenant) and at the end of an earlier cycle: an entry whose count reached the cycle length ended it, so the entry after it began
 * a cycle even if its count was typed by hand to something other than 1, as the next-payment rule reads it.
 *
 * A portion whose count never resets has no hike cycle and so no first payment after a hike to trust: its anchor is the latest
 * entry itself, and the suggestion follows the last payment, as it always did.
 */
export function findPriorWithAnchor(
  rows: ScheduleRow[],
  portion: Pick<PortionConfig, "id" | "cycleLength">,
  before?: YearMonth,
): { month: YearMonth; entry: PortionEntry; anchor: PortionEntry } | null {
  const latest = latestEntryRow(rows, portion.id, before);
  if (!latest) return null;
  const { month, entry } = latest;
  if (portion.cycleLength === null || entry.count === 1) return { month, entry, anchor: entry };

  let anchor = entry;
  for (const earlier of entriesBefore(rows, portion.id, month)) {
    if (anchor.count === 1) break;
    if (!sameTenantName(earlier.entry.tenant, entry.tenant) || startsNewCycle(earlier.entry.count, portion.cycleLength)) break;
    anchor = earlier.entry;
  }
  return { month, entry, anchor };
}

/**
 * The payment after `prior`. `baseAmount` is the rent the suggestion is worked from: the portion's true rent, the cycle's first
 * payment (see `findPriorWithAnchor`). It is `prior`'s own amount when not given.
 */
export function nextPayment(
  prior: PortionEntry,
  portion: PortionConfig,
  baseAmount: number = prior.amount,
): NextPayment {
  const newCycle = startsNewCycle(prior.count, portion.cycleLength);
  return {
    tenant: prior.tenant,
    count: nextCount(prior.count, portion.cycleLength),
    previousAmount: baseAmount,
    startsNewCycle: newCycle,
    suggestedAmount: suggestAmount(baseAmount, portion.hikePercent, newCycle),
  };
}

/**
 * The rent a month is measured against. None when there is no earlier entry, and none for a paid card whose tenant is not the
 * earlier entry's tenant: a new tenant's first payment has no previous rent to compare with.
 *
 * The first payment of a new cycle (the earlier entry ended the cycle) is the rent of the cycle, whatever it is: a hike the owner
 * rounded, or a rent agreed some other way, so it is its own reference and never shows as more or less. Any other month is
 * measured against the suggested amount, which is the true rent of its cycle (the cycle's first payment), so an amount agreed for
 * one month still shows as more or less than rent, and moves nothing after it.
 */
export function rentReference(entry: PortionEntry | null, next: NextPayment | null): number | null {
  if (!next) return null;
  if (entry && !sameTenantName(entry.tenant, next.tenant)) return null;
  if (entry && next.startsNewCycle) return entry.amount;
  return next.suggestedAmount;
}

/** The month's figures: they follow from its cards alone. */
export function monthTotals(cards: PortionCard[]): Pick<MonthView, "received" | "due" | "difference" | "paidCount"> {
  return {
    received: sumAmounts(cards.map((card) => card.entry?.amount)),
    due: sumAmounts(cards.map((card) => card.rentReference ?? card.entry?.amount)),
    difference: sumAmounts(cards.map((card) => card.rentDifference)),
    paidCount: cards.filter((card) => card.status === "paid").length,
  };
}

/**
 * `today` (YYYY-MM-DD, India time) is given only where the real month screen is built: with it, a tenant whose Move-out date has not
 * come yet keeps their details on the card, by the rule the tenant page uses for its current tenant (`leavingTenancy`, matched to
 * the tenant the Schedule's latest entry names). Without it the card is as it always was. Nothing else about the card depends on it.
 */
export function deriveMonthView(
  rows: ScheduleRow[],
  portions: PortionConfig[],
  month: YearMonth,
  tenancies: Tenancy[] = [],
  cellsToFix: readonly CellToFix[] = [],
  facts: UndoFacts = NO_UNDO_FACTS,
  today?: string,
): MonthView {
  // A switched-off portion is on the screen in a month it has an entry for (its history) and in any month it is still let in, by
  // the vacancy rule (its tenant has not moved out), so switching it off, or switching it off by hand, can never hide rent that
  // is owed. From the month it is vacant, or if it never had a tenant, it has no card and adds nothing to what is due.
  const shown = portions.filter(
    (portion) => !portion.inactive || occupancyFor(rows, tenancies, portion.id, month).state === "occupied",
  );
  const cards: PortionCard[] = shown.map((portion) => {
    const entry = findEntryForMonth(rows, portion.id, month);
    const found = findPriorWithAnchor(rows, portion, month);
    const next = found ? nextPayment(found.entry, portion, found.anchor.amount) : null;
    const later = hasLaterEntry(rows, portion.id, month);
    // A portion whose last tenant has moved out has nothing due: no rent suggested, nothing to log or undo.
    // On a paid card this is what it would be if its payment were undone; that can be vacant only if a tenant has moved out. The
    // undo of a payment 1 also takes back the tenancy a New tenant added with it.
    // What undoing this payment would do to the Tenants tab, by the one rule the server writes by (new-tenant-undo.ts).
    const decision: UndoDecision | null =
      entry?.count === 1
        ? decideUndo({
            rows,
            month,
            portionId: portion.id,
            tenant: entry.tenant,
            tenancies,
            requests: requestsSince(facts.payments, portion.name, month),
            tenancyLog: facts.tenancyLog,
            cellsToFix,
          })
        : null;
    const occupancy =
      !entry || tenancies.some((t) => t.portionId === portion.id && t.moveOut !== "")
        ? occupancyWithoutEntry(rows, decision ? withoutUndoneTenant(tenancies, decision) : tenancies, portion.id, month)
        : null;
    if (!entry && occupancy?.state === "vacant") {
      return {
        portionId: portion.id,
        name: portion.name,
        cycleLength: portion.cycleLength,
        status: "vacant",
        entry: null,
        next: null,
        rentReference: null,
        rentDifference: null,
        undoBlockedReason: null,
        tenancy: null,
        vacancy: { since: occupancy.since, previousTenant: occupancy.previousTenant },
        ...(next ? { nextIfRelet: next } : {}),
        ...(later ? { laterEntry: true } : {}),
      };
    }
    const reference = rentReference(entry, next);
    // Details are shown only for the tenant the card shows, so they never outlive a change of tenant.
    const name = entry?.tenant ?? next?.tenant;
    const current =
      currentTenancy(tenancies, portion.id) ??
      (today === undefined ? null : leavingTenancy(tenancies, portion.id, today, findLatestEntry(rows, portion.id)?.tenant || null));
    const summary = current && name !== undefined && sameTenantName(current.tenant, name) ? summarize(current) : null;
    // Why this month cannot be logged on the card: the same two refusals the server makes (see logPayment and ensureMonthRow).
    const logBlocked =
      !entry && next
        ? hasLaterEntryOfTenant(rows, portion.id, month, next.tenant, next.startsNewCycle ? undefined : next.count)
          ? LATER_ENTRY_LOG_REASON
          : missingRowReason(rows, month)
        : undefined;
    return {
      portionId: portion.id,
      name: portion.name,
      cycleLength: portion.cycleLength,
      status: entry ? "paid" : next ? "pending" : "needs-tenant",
      entry,
      next,
      rentReference: reference,
      rentDifference: entry && reference !== null ? entry.amount - reference : null,
      undoBlockedReason: entry && later ? LATER_ENTRY_REASON : null,
      tenancy: summary,
      vacancy: null,
      ...(logBlocked !== undefined ? { logBlockedReason: logBlocked } : {}),
      ...(decision && decision.withdraw.length > 0 ? { undoWithdraws: [...new Set(decision.withdraw.map((t) => t.tenant.trim()))] } : {}),
      // Only on the card of a switched-off portion (which is let in this month, so it is never vacant above).
      ...(portion.inactive ? { inactive: true } : {}),
      ...(!entry && later ? { laterEntry: true } : {}),
      ...(entry && occupancy?.state === "vacant"
        ? { vacancyIfUndone: { since: occupancy.since, previousTenant: occupancy.previousTenant } }
        : {}),
    };
  });

  // Only for a card that has no payment: with the month on two rows, the other one may hold it.
  const toFix = cellsToFix.filter(
    (item) => compareYm(item.month, month) === 0 && cards.some((card) => card.portionId === item.portionId && card.entry === null),
  );

  return { month, cards, ...monthTotals(cards), ...(toFix.length > 0 ? { cellsToFix: toFix } : {}) };
}
