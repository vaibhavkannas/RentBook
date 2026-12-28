import { cleanText, MAX_NAME_LENGTH, requireDay } from "@/lib/domain/input-rules";
import { writeMonth } from "@/lib/domain/month-codec";
import {
  deriveMonthView,
  findEntryForMonth,
  findNextEntry,
  findPriorEntry,
  hasLaterEntry,
  hasLaterEntryOfTenant,
  LATER_ENTRY_LOG_REASON,
  LATER_ENTRY_REASON,
  missingRowReason,
} from "@/lib/domain/month-view";
import { nextCount, sumAmounts } from "@/lib/domain/rent-rules";
import { occupancyFor } from "@/lib/domain/vacancy";
import { decideUndo, NO_UNDO_FACTS, requestsSince, type PaymentLogLine, type UndoFacts } from "@/lib/domain/new-tenant-undo";
import { MAX_RUPEES, sameTenantName, type Tenancy, type TenancyFields } from "@/lib/domain/tenancy";
import { tenancyLogRows, type TenancyLogRow } from "@/lib/domain/tenancy-log";
import type {
  CellToFix,
  MonthView,
  PortionConfig,
  PortionEntry,
  ScheduleRow,
  YearMonth,
} from "@/lib/domain/types";
import { addMonths, compareYm, todayIso, ymKey } from "@/lib/domain/year-month";
import { AppError, conflict, sheetStructure, unconfirmed, unknownPortion, validation } from "@/lib/errors";
import { formatDay, formatMonthTitle, formatRupees, namedList, wholeRupeesMessage } from "@/lib/format";
import { RELOAD_HINT, RELOAD_STEP, reloadThen } from "@/lib/recovery-hint";
import { errorLogFields, logEvent } from "@/lib/server/log";
import { colLetter } from "./a1";
import { appendWithRetry } from "./append-log";
import { text } from "./cells";
import type { SheetsGateway } from "./gateway";
import { columnsOf, duplicateMonths, parseSchedule, type ScheduleLayout } from "./schedule";
import {
  ensureTabs,
  LOG_TAB,
  parseSettings,
  readSettings,
  SETTINGS_RANGE,
  SETTINGS_TAB,
  updateSettings,
  type SettingsUpdate,
  withPercentHikes,
} from "./settings-store";
import { createSnapshotCache, type SnapshotCache } from "./snapshot-cache";
import { loadTenancyLog, type TenancyLogRead } from "./tenancy-log-read";
import {
  parseTenancyLog,
  recordTenancyHistory,
  TENANCY_LOG_RANGE,
  TENANCY_LOG_TAB,
  type HistoryOutcome,
  type TenancyLogItem,
} from "./tenancy-log-store";
import { checkNewTenancy, recordNewTenant, takeBackNewTenant, type NewTenantRequest } from "./tenancy-writes";
import { parseTenancies, readTenancies, TENANTS_RANGE, TENANTS_TAB } from "./tenants-store";
import { withWriteLock } from "./write-lock";

export type Snapshot = {
  portions: PortionConfig[];
  layout: ScheduleLayout;
  rows: ScheduleRow[];
  /** The Count and Amount cells that are not a number where one was meant. Left out when there are none. */
  cellsToFix?: CellToFix[];
  /** Every row of the Tenants tab. Empty when the tab has a problem (see `tenantsProblem`). */
  tenancies: Tenancy[];
  /**
   * Set when the Tenants tab cannot be used, for example because a header was changed: what is wrong, in
   * words. Everything else in the snapshot is still good, so rent logging and the month views keep working;
   * the tenancy writes refuse and the tenant page shows this.
   */
  tenantsProblem?: string;
  /** The same for the server log, without the text it quotes: what `tenantsProblem` is thrown again with. */
  tenantsProblemLog?: string;
};

export type SheetsContext = {
  gateway: SheetsGateway;
  scheduleTab: string;
  /** The header of the monthly total column, or null for none (TOTAL_HEADER not set): the app then writes no total. */
  totalHeader: string | null;
  /** Short-lived copy of the Settings, Schedule and Tenants reads. Page views use it; writes never do. */
  cache?: SnapshotCache<Snapshot>;
  /** Short-lived copy of the Payments Log, for the Activity page. */
  activityCache?: SnapshotCache<ActivityItem[]>;
  /** Short-lived copy of the Settings tab, for the Settings page. */
  settingsCache?: SnapshotCache<PortionConfig[]>;
  /** Short-lived copy of the Tenancy Log, for the History on the tenant page. */
  tenancyLogCache?: SnapshotCache<TenancyLogRead>;
  /** The logs the month screen reads for what an undo of a New tenant would do (see `getUndoFacts`). */
  undoFactsCache?: SnapshotCache<UndoFacts>;
};

/**
 * The Tenants tab's rows, or none and what is wrong with the tab when its structure is wrong. Only a
 * sheet-structure problem is turned into a message: any other failure is still a failure of the whole read.
 */
function parseTenanciesOrProblem(values: unknown[][]): Pick<Snapshot, "tenancies" | "tenantsProblem" | "tenantsProblemLog"> {
  try {
    return { tenancies: parseTenancies(values) };
  } catch (error) {
    if (error instanceof AppError && error.code === "sheet-structure") {
      return { tenancies: [], tenantsProblem: error.message, tenantsProblemLog: error.logMessage };
    }
    throw error;
  }
}

/** The two logs as far as the undo of a New tenant needs them. A Tenancy Log with wrong headers says nothing (it is not guessed at). */
function readUndoFacts(paymentsLog: unknown[][], tenancyLog: unknown[][]): UndoFacts {
  const payments: PaymentLogLine[] = paymentsLog.slice(1).map((row) => ({
    savedAt: text(row[0]),
    month: text(row[1]),
    portion: text(row[2]),
    tenant: text(row[3]),
    count: row[5],
    dateReceived: text(row[6]),
    loggedBy: text(row[7]),
    action: text(row[8]),
  }));
  const parsed = parseTenancyLog(tenancyLog);
  return { payments, tenancyLog: parsed.problem === undefined ? parsed.items : [] };
}

/**
 * The Payments Log and the Tenancy Log as the undo of a New tenant reads them, in one call. Never part of the snapshot (a deleted
 * or damaged log tab must not stop a page): when they cannot be read the answer is "nothing known", and an undo then takes
 * back nothing from the Tenants tab, and the card says nothing of it.
 */
async function readUndoFactsFresh(ctx: SheetsContext): Promise<UndoFacts> {
  try {
    const [payments, tenancyLog] = await ctx.gateway.getManyValues(
      [
        { tab: LOG_TAB, a1: "A1:I" },
        { tab: TENANCY_LOG_TAB, a1: TENANCY_LOG_RANGE },
      ],
      "UNFORMATTED_VALUE",
    );
    return readUndoFacts(payments ?? [], tenancyLog ?? []);
  } catch (error) {
    logEvent("warn", "undo-facts-unread", errorLogFields(error, "The Tenancy Log could not be read, so an undo looks only at the Payments Log and the stamps in the Tenants tab"));
  }
  // Without the Tenancy Log the rows that still carry their request's own stamp can be told; no more.
  try {
    return readUndoFacts(await ctx.gateway.getValues(LOG_TAB, "A1:I", "UNFORMATTED_VALUE"), []);
  } catch (error) {
    logEvent("warn", "undo-facts-unread", errorLogFields(error, "The Payments Log could not be read, so what undoing a New tenant takes back is not known"));
    return NO_UNDO_FACTS;
  }
}

/** Whether a month view has a paid first payment of a portion that has Tenants rows: the only card an undo of a New tenant can change. */
export function viewsNeedUndoFacts(views: readonly MonthView[], tenancies: readonly Tenancy[]): boolean {
  return tenancies.length > 0 && views.some((view) => view.cards.some((card) => card.entry?.count === 1));
}

/**
 * What the month screen needs to say what undoing a New tenant would do (the undo sentence and the vacant picture), kept for 15
 * seconds like the snapshot and thrown away by every write. Read only when `viewsNeedUndoFacts` says a card can use it.
 */
export async function getUndoFacts(ctx: SheetsContext, options: { minFetchedAt?: number } = {}): Promise<UndoFacts> {
  return ctx.undoFactsCache ? ctx.undoFactsCache.get(options.minFetchedAt) : readUndoFactsFresh(ctx);
}

/**
 * Reads Settings, the Schedule and the Tenants tab with ONE request to Google (after the one-time tab check),
 * so the three always describe the same moment and a page view costs one call against the quota. Never cached.
 * A problem with the Tenants tab alone does not fail the read: see `Snapshot.tenantsProblem`.
 */
export async function loadSnapshot(ctx: SheetsContext): Promise<Snapshot> {
  await ensureTabs(ctx.gateway, ctx.scheduleTab);
  const [settings, schedule, tenants] = await ctx.gateway.getManyValues(
    [
      { tab: SETTINGS_TAB, a1: SETTINGS_RANGE },
      { tab: ctx.scheduleTab, a1: "A1:ZZ" },
      { tab: TENANTS_TAB, a1: TENANTS_RANGE },
    ],
    "UNFORMATTED_VALUE",
  );
  const portions = parseSettings(await withPercentHikes(ctx.gateway, settings));
  return {
    portions,
    ...parseSchedule(schedule, portions, ctx.totalHeader),
    ...parseTenanciesOrProblem(tenants),
  };
}

export const SNAPSHOT_TTL_MS = 15_000;

/** Adds the page-view caches to a context: the month views and tenants, the Activity page, the Settings page and the tenant page's History. */
export function withSnapshotCache(ctx: SheetsContext, ttlMs = SNAPSHOT_TTL_MS): SheetsContext {
  ctx.cache = createSnapshotCache(() => loadSnapshot(ctx), ttlMs);
  ctx.activityCache = createSnapshotCache(() => loadActivity(ctx), ttlMs);
  ctx.settingsCache = createSnapshotCache(() => loadSettings(ctx), ttlMs);
  ctx.tenancyLogCache = createSnapshotCache(() => loadTenancyLog(ctx), ttlMs);
  ctx.undoFactsCache = createSnapshotCache(() => readUndoFactsFresh(ctx), ttlMs);
  return ctx;
}

/** Throws away every page-view copy. Every write calls this, whether it worked or not, so no page shows what it replaced. */
export function invalidateCaches(ctx: SheetsContext): void {
  ctx.cache?.invalidate();
  ctx.activityCache?.invalidate();
  ctx.settingsCache?.invalidate();
  ctx.tenancyLogCache?.invalidate();
  ctx.undoFactsCache?.invalidate();
}

/**
 * The snapshot a page reads: the cached copy when the context has a cache (`minFetchedAt`, ms since epoch, rejects a copy read
 * before that time), a fresh read when it has none. The month views, the tenant pages and the screens that look across months
 * all take it from here, so they share one cache entry and cost one Google read between them.
 */
export async function getSnapshot(ctx: SheetsContext, options: { minFetchedAt?: number } = {}): Promise<Snapshot> {
  return ctx.cache ? ctx.cache.get(options.minFetchedAt) : loadSnapshot(ctx);
}

export async function getMonthView(
  ctx: SheetsContext,
  month: YearMonth,
  options: { minFetchedAt?: number; now?: Date } = {},
): Promise<MonthView> {
  const { portions, rows, tenancies, cellsToFix } = await getSnapshot(ctx, options);
  const today = todayIso(options.now ?? new Date());
  const view = deriveMonthView(rows, portions, month, tenancies, cellsToFix, undefined, today);
  // A first payment's card says what undoing it would do, which the two logs tell: they are read only for such a card.
  return viewsNeedUndoFacts([view], tenancies)
    ? deriveMonthView(rows, portions, month, tenancies, cellsToFix, await getUndoFacts(ctx, options), today)
    : view;
}

async function loadSettings(ctx: SheetsContext): Promise<PortionConfig[]> {
  await ensureTabs(ctx.gateway, ctx.scheduleTab);
  return readSettings(ctx.gateway);
}

/** The portions in the Settings tab. `minFetchedAt` (ms since epoch) rejects a cached copy read before that time. */
export async function getSettings(
  ctx: SheetsContext,
  options: { minFetchedAt?: number } = {},
): Promise<PortionConfig[]> {
  return ctx.settingsCache ? ctx.settingsCache.get(options.minFetchedAt) : loadSettings(ctx);
}

/**
 * Saves the name, cycle length and hike of portions. It writes by the Settings row each portion sits on, which it reads inside
 * this call, so it takes its turn in the write lock: a reorder (or an add) moves rows, and a save that read the rows before it and
 * wrote after it would put a name and a hike on the wrong portion.
 */
export async function saveSettings(
  ctx: SheetsContext,
  updates: SettingsUpdate[],
): Promise<PortionConfig[]> {
  return withWriteLock(async () => {
    try {
      await ensureTabs(ctx.gateway, ctx.scheduleTab);
      await updateSettings(ctx.gateway, updates);
      return await readSettings(ctx.gateway);
    } finally {
      invalidateCaches(ctx);
    }
  });
}

/**
 * Refuses a write for a month that is on two or more rows. Reading takes the lower row that has an entry for the portion, so an
 * edit could go into one row while the other keeps the old amount, and an undo of the one would bring the other back. Nothing
 * tells which row the owner means, so nothing is written until the Sheet has one. It is a problem of the Sheet, not a conflict:
 * loading the page again would not help, and the undo sheet then shows these words.
 */
function requireSingleMonthRow(rows: ScheduleRow[], month: YearMonth): void {
  const twice = duplicateMonths(rows).find((item) => compareYm(item.month, month) === 0);
  if (!twice) return;
  const title = formatMonthTitle(month);
  throw sheetStructure(
    `${title} is on more than one row of the Schedule tab (rows ${namedList(twice.rows.map(String))}), so nothing was changed. Keep one row for ${title} in your Sheet, then try again.`,
  );
}

/** The sheet row for `month`. A write asks for it only after `requireSingleMonthRow`, so there is one at most. */
function findMonthRow(rows: ScheduleRow[], month: YearMonth): ScheduleRow | undefined {
  const matches = rows.filter((row) => compareYm(row.month, month) === 0);
  return matches[matches.length - 1];
}

function sameEntry(a: PortionEntry, b: PortionEntry): boolean {
  return a.tenant === b.tenant && a.count === b.count && a.amount === b.amount;
}

/**
 * The total column when the app has to fill it in itself on `row`: there is one, and the cell holds a typed value
 * (read with the FORMULA render), not a formula that adds the row up. Null when there is no total column (nothing
 * is read) or the total is a formula.
 */
async function typedTotalCol(
  ctx: SheetsContext,
  layout: ScheduleLayout,
  row: number,
): Promise<number | null> {
  const col = layout.totalCol;
  if (col === null) return null;
  const cells = await ctx.gateway.getValues(ctx.scheduleTab, `${colLetter(col)}${row}`, "FORMULA");
  const value = cells[0]?.[0];
  return typeof value === "string" && value.startsWith("=") ? null : col;
}

/**
 * Returns the sheet row for `month`. A missing month is added below the last
 * month row, cloned from it (so formatting and the total formula carry over)
 * with every payment cell blanked. Months are only ever added in order: a
 * month that is not later than the last month row is refused.
 *
 * The clone OVERWRITES its target row without looking at it, and the Sheet cannot make "check, then
 * clone" one step. So the target row is read again as late as possible, right before the clone, and a row
 * that is no longer empty (someone added this month, or typed under the table, a moment ago) is refused.
 */
async function ensureMonthRow(
  ctx: SheetsContext,
  loaded: Snapshot,
  month: YearMonth,
  typedTotal: number | null,
): Promise<number> {
  const existing = findMonthRow(loaded.rows, month);
  if (existing) return existing.rowNumber;

  const last = loaded.rows[loaded.rows.length - 1];
  if (!last) {
    throw sheetStructure("The Schedule tab has no month rows yet. Type this month's row, with each portion's tenant, count and amount, then try again.");
  }
  // Month rows are only ever added in order, so a month with no row of its own is refused unless it is
  // the very next one. The words say what to do: add the row by hand, or log the earlier month first.
  const title = formatMonthTitle(month);
  const missing = missingRowReason(loaded.rows, month);
  if (missing !== undefined) throw validation(missing);
  const following = addMonths(last.month, 1);
  if (compareYm(month, following) > 0) {
    throw validation(
      `Can't add ${title} yet: the Schedule's last month is ${formatMonthTitle(last.month)}. Log ${formatMonthTitle(following)} first, or add the row for ${title} in your Sheet.`,
    );
  }

  const { layout } = loaded;
  const newRow = layout.lastDataRow + 1;

  // Blank every value the copy would carry over (portion cells, a typed total, notes,
  // columns of portions missing from Settings); keep only formulas and the Month cell.
  const source =
    (await ctx.gateway.getValues(ctx.scheduleTab, `A${layout.lastDataRow}:ZZ${layout.lastDataRow}`, "FORMULA"))[0] ?? [];
  // Only the portions that have columns: a switched-off portion whose columns were deleted has none to blank.
  const clearCols = new Set(
    [...layout.portionCols.values()].flatMap((cols) => [cols.tenant, cols.count, cols.amount]),
  );
  source.forEach((cell, col) => {
    const isFormula = typeof cell === "string" && cell.startsWith("=");
    if (col !== layout.monthCol && cell !== "" && cell !== undefined && !isFormula) clearCols.add(col);
  });
  if (typedTotal !== null) clearCols.add(typedTotal);

  const below = await ctx.gateway.getValues(ctx.scheduleTab, `A${newRow}:ZZ${newRow}`, "FORMULA");
  const occupied = below.some((row) => row.some((cell) => cell !== undefined && cell !== ""));
  if (occupied) {
    throw conflict(
      `Row ${newRow} of the Schedule tab in your Sheet is below the last month but not empty, so a new month row cannot be added there. If someone else just added this month, ${RELOAD_STEP}, then try again.`,
    );
  }
  await ctx.gateway.cloneRow(ctx.scheduleTab, layout.lastDataRow, newRow, [...clearCols], [
    { col: layout.monthCol, value: writeMonth(layout.codec, month) },
  ]);
  return newRow;
}

export type LogPaymentInput = {
  month: YearMonth;
  portionId: string;
  amount: number;
  /** YYYY-MM-DD */
  dateReceived: string;
  /** Set when a new tenant moves in: count restarts at 1. */
  newTenantName?: string;
  /**
   * Tenancy details for the new tenant. Only used together with `newTenantName`. Checked before
   * anything is written, so bad details refuse the whole request.
   */
  tenancy?: TenancyFields;
  /** Replace an amount that is already recorded for this month. */
  overwrite?: boolean;
  /**
   * What the person saw on screen when they chose to edit. The edit is refused if the Sheet
   * no longer holds exactly this entry, so a stale screen cannot change or recreate a payment.
   */
  expected?: PortionEntry;
};

export type LogAction = "Logged" | "Edited" | "Undone";

/** Saved at, month, portion, tenant, amount, count, date received, logged by, action. */
export type LogRow = [string, string, string, string, number, number, string, string, LogAction];

export type LogPaymentResult = {
  entry: PortionEntry;
  /** False when the Schedule was saved but the Payments Log row could not be written. */
  logWritten: boolean;
  logRow: LogRow;
  /**
   * Only present when a new tenant was named. False when the payment was saved but the tenancy
   * rows could not be written; the details can be added from the tenant's page.
   */
  tenancyWritten?: boolean;
  /**
   * Only present when the tenancy rows were written: whether the Tenancy Log rows for them are in the Tenancy Log (true as well
   * when there was nothing to add). False leaves the payment and the tenancy saved. Server-only, with `historyRows`: the routes
   * turn them into a signed retry token (see withHistoryToken).
   */
  historyWritten?: boolean;
  historyRows?: TenancyLogRow[];
};

export type LogPaymentOptions = {
  now: Date;
  /** Email of the signed-in person. */
  loggedBy: string;
  retryDelayMs?: number;
};

function validateMonth({ year, month }: YearMonth): void {
  if (
    !Number.isInteger(year) ||
    year < 2000 ||
    year > 2200 ||
    !Number.isInteger(month) ||
    month < 1 ||
    month > 12
  ) {
    throw validation("Month must be a real month.");
  }
}

function validateInput(input: LogPaymentInput): string | undefined {
  validateMonth(input.month);
  if (!Number.isInteger(input.amount) || input.amount < 1 || input.amount > MAX_RUPEES) {
    throw validation(wholeRupeesMessage("Amount", 1, MAX_RUPEES), "amount");
  }
  requireDay(input.dateReceived, "Date received");
  if (input.newTenantName === undefined) return undefined;
  return cleanText(input.newTenantName, "Tenant name", { max: MAX_NAME_LENGTH, required: true });
}

/** Writes are taken one at a time, in the order they arrive (see withWriteLock). */
export async function logPayment(
  ctx: SheetsContext,
  input: LogPaymentInput,
  options: LogPaymentOptions,
): Promise<LogPaymentResult> {
  return withWriteLock(async () => {
    try {
      return await logPaymentUnchecked(ctx, input, options);
    } finally {
      invalidateCaches(ctx);
    }
  });
}

const NOT_SAVED_MESSAGE = `Your change may not have been saved. ${reloadThen("check this month")}`;

type WrittenCell = { col: number; value: unknown };

const isEmptyCell = (cell: unknown) => cell === undefined || cell === null || cell === "";

/** True when the row holds each of these cells: the same value, or nothing where nothing was meant. */
const holds = (stored: unknown[], cells: WrittenCell[]) =>
  cells.every(({ col, value }) => (isEmptyCell(value) ? isEmptyCell(stored[col]) : stored[col] === value));

/**
 * Reads the row just written (ONE read, unformatted) and refuses with a conflict when a cell this request
 * wrote does not hold what was written: the write did not land, or someone changed the cell a moment
 * later. Only the cells in `written` are compared; the rest of the row is nobody's business here.
 *
 * When the read itself fails (Google slow, limiting requests, a lost connection) nothing is known about the
 * cells, and they are already written. That is "written but not verified", not a conflict: it is logged on
 * the server and the caller carries on, so the Payments Log row is still added and the owner sees the
 * normal result. Only a read that came back and did not match is refused.
 */
async function confirmWritten(ctx: SheetsContext, row: number, written: WrittenCell[]): Promise<void> {
  let stored: unknown[];
  try {
    stored = (await ctx.gateway.getValues(ctx.scheduleTab, `A${row}:ZZ${row}`, "UNFORMATTED_VALUE"))[0] ?? [];
  } catch (error) {
    logEvent(
      "warn",
      "read-back-failed",
      errorLogFields(error, `Schedule row ${row} was written but could not be read back (written, not verified); carrying on`),
    );
    return;
  }
  if (!holds(stored, written)) throw conflict(NOT_SAVED_MESSAGE);
}

/** What a person is told when a payment, an edit or an undo is "unconfirmed" (see writeEntryCells). */
export const UNCONFIRMED_SAVE_MESSAGE = `Google didn't confirm the save, so it may or may not be in your Sheet. ${reloadThen("check before trying again")}`;
export const UNCONFIRMED_UNDO_MESSAGE = `Google didn't confirm the undo, so the payment may or may not still be in your Sheet. ${reloadThen("check before trying again")}`;

/**
 * The longest wait for the read that follows a lost write. Google may already have used up the 10 seconds of a call, and the
 * request is cut off after 15, so this read cannot have 10 of its own.
 */
export const LOST_WRITE_READ_LIMIT_MS = 2_500;

/** Failures that say Google refused the write: nothing was done, so there is nothing to look for. */
const isRefusal = (error: unknown) =>
  error instanceof AppError && ["config", "sheet-structure", "validation"].includes(error.code);

/** The row as it is now, or null when it could not be read within LOST_WRITE_READ_LIMIT_MS. */
async function readRowSoon(ctx: SheetsContext, row: number): Promise<unknown[] | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reading = ctx.gateway.getValues(ctx.scheduleTab, `A${row}:ZZ${row}`, "UNFORMATTED_VALUE").then(
    (values) => values[0] ?? [],
    (error: unknown) => {
      logEvent("warn", "read-back-failed", errorLogFields(error, `Schedule row ${row} could not be read after a write whose answer was lost`));
      return null;
    },
  );
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), LOST_WRITE_READ_LIMIT_MS);
  });
  try {
    return await Promise.race([reading, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Writes one portion's cells in `row` of the Schedule (its tenant, count and amount, then a typed total when there is one), all in
 * one request, and checks them. `before` is the entry the row holds now, null for none.
 *
 * A write that fails is not always a write that was not done: Google can save it and its answer can be lost (a timeout, a dropped
 * connection). So after any failure that is not a plain refusal the row is read, once and briefly:
 *  - it holds what was written: the write is done, and the caller carries on as after any other;
 *  - it still holds what was there before: the write was not done, and the failure is passed on as it was;
 *  - it could not be read, or holds something else: nobody knows, and that is the "unconfirmed" error, with `unsure` as its words.
 * "Too many requests" is itself a refusal, but the gateway may have tried before it and lost that answer, so the row is read then
 * too; when that read fails as well, the refusal stands.
 */
async function writeEntryCells(
  ctx: SheetsContext,
  row: number,
  cells: WrittenCell[],
  before: PortionEntry | null,
  unsure: string,
): Promise<void> {
  try {
    await ctx.gateway.updateValues(
      cells.map(({ col, value }) => ({ tab: ctx.scheduleTab, a1: `${colLetter(col)}${row}`, values: [[value]] })),
    );
  } catch (error) {
    if (isRefusal(error)) throw error;
    const stored = await readRowSoon(ctx, row);
    if (stored === null) {
      if (error instanceof AppError && error.code === "rate-limited") throw error;
      logEvent("warn", "write-answer-lost", errorLogFields(error, `Schedule row ${row}: a write failed and the row could not be read, so it is not known whether it was saved`));
      throw unconfirmed(unsure);
    }
    if (holds(stored, cells)) {
      logEvent("warn", "write-answer-lost", errorLogFields(error, `Schedule row ${row}: a write failed but the row holds it, so it was saved; carrying on`));
      return;
    }
    const [tenant, count, amount] = cells;
    // The entry's name was trimmed when it was read, and a name typed by hand can have spaces around it.
    const found = [...stored];
    if (typeof found[tenant.col] === "string") found[tenant.col] = text(found[tenant.col]).trim();
    const old: WrittenCell[] = [
      { col: tenant.col, value: before?.tenant },
      { col: count.col, value: before?.count },
      { col: amount.col, value: before?.amount },
    ];
    if (holds(found, old)) throw error;
    logEvent("warn", "write-answer-lost", errorLogFields(error, `Schedule row ${row}: a write failed and the row holds neither the old nor the new values`));
    throw unconfirmed(unsure);
  }
  await confirmWritten(ctx, row, cells);
}

async function logPaymentUnchecked(
  ctx: SheetsContext,
  input: LogPaymentInput,
  options: LogPaymentOptions,
): Promise<LogPaymentResult> {
  const newTenant = validateInput(input);
  // Bad tenancy details refuse the whole request, before anything is read or written.
  const newTenancy =
    newTenant !== undefined && input.tenancy !== undefined
      ? checkNewTenancy(input.portionId, newTenant, input.tenancy)
      : undefined;
  const loaded = await loadSnapshot(ctx);
  const portion = loaded.portions.find((p) => p.id === input.portionId);
  if (!portion) throw unknownPortion();

  // Before anything about the entry: a Replace must not be offered for such a month.
  requireSingleMonthRow(loaded.rows, input.month);
  const monthRow = findMonthRow(loaded.rows, input.month);
  const existing = findEntryForMonth(loaded.rows, portion.id, input.month);
  if (input.expected) {
    if (!existing) {
      throw conflict(
        `Nothing to edit. ${portion.name} has no payment recorded for ${formatMonthTitle(input.month)} any more. ${reloadThen("check the card")}`,
      );
    }
    if (!sameEntry(existing, input.expected)) {
      throw conflict(
        `${portion.name} for ${formatMonthTitle(input.month)} was changed by someone else. ${RELOAD_HINT}`,
      );
    }
  }
  // A switched-off portion takes no new tenant, whatever the month, and no rent for a month it is genuinely off in (vacant, or never
  // let). Its entries can still be edited and undone, and a month it is still let in (its tenant has not moved out) is owed and can
  // be logged: the month view keeps its card there, so a switch-off can never hide rent.
  if (portion.inactive) {
    // "Occupied" is also a month that has an entry: so this is where a plain log (or an edit) is taken.
    const takesRent = occupancyFor(loaded.rows, loaded.tenancies, portion.id, input.month).state === "occupied";
    if (newTenant !== undefined) {
      throw conflict(
        `${portion.name} is switched off in Portion settings. Switch the portion on first to start a new tenant.${takesRent ? " You can still log rent for it." : ""}`,
      );
    }
    if (!existing && !takesRent) {
      throw conflict(`${portion.name} is switched off in Portion settings. Switch it back on to log rent for it.`);
    }
  }
  // A portion whose last tenant has moved out has nobody to take this month's rent from: a plain log would carry the
  // leaver's name and count on. A new tenant is how it starts again, and that is not refused.
  if (newTenant === undefined && !existing) {
    const occupancy = occupancyFor(loaded.rows, loaded.tenancies, portion.id, input.month);
    if (occupancy.state === "vacant") {
      throw conflict(
        `${portion.name} is vacant in ${formatMonthTitle(input.month)}: ${occupancy.previousTenant} ${occupancy.since > todayIso(options.now) ? "will move out" : "moved out"} on ${formatDay(occupancy.since)}. ${reloadThen("add the new tenant with New tenant")}`,
      );
    }
  }
  if (existing && !input.overwrite) {
    throw conflict(
      `${portion.name} already has ${formatRupees(existing.amount)} recorded for ${formatMonthTitle(input.month)}.`,
      // The whole entry, so a Replace can send it back as `expected` and be refused if it changed since.
      { existingAmount: existing.amount, existingTenant: existing.tenant, existingCount: existing.count },
    );
  }
  if (!existing && monthRow && !input.overwrite) {
    // A cell with an amount but no valid count is not a complete entry, yet it is not empty either.
    const cols = columnsOf(loaded.layout, portion.id);
    const rowCells =
      (
        await ctx.gateway.getValues(
          ctx.scheduleTab,
          `A${monthRow.rowNumber}:ZZ${monthRow.rowNumber}`,
          "UNFORMATTED_VALUE",
        )
      )[0] ?? [];
    const hasData = [cols.tenant, cols.count, cols.amount].some(
      (col) => rowCells[col] !== undefined && rowCells[col] !== "",
    );
    if (hasData) {
      const cells = (loaded.cellsToFix ?? [])
        .filter((item) => item.portionId === portion.id && compareYm(item.month, input.month) === 0)
        .map((item) => item.cell);
      const where = cells.length === 0 ? "" : ` (${cells.length === 1 ? "cell" : "cells"} ${namedList(cells)})`;
      throw conflict(
        `${portion.name} already has incomplete data in row ${monthRow.rowNumber} of the Schedule tab${where}. Fix or clear it in the sheet first.`,
      );
    }
  }

  const prior = findPriorEntry(loaded.rows, portion.id, input.month);
  let tenant: string;
  let count: number;
  if (newTenant !== undefined) {
    tenant = newTenant;
    count = 1;
  } else if (existing) {
    // Overwriting keeps the tenant and count already recorded; only the amount changes.
    tenant = existing.tenant;
    count = existing.count;
  } else if (prior) {
    tenant = prior.tenant;
    count = nextCount(prior.count, portion.cycleLength);
  } else {
    throw validation("This portion has no tenant yet. Enter a tenant name.", "newTenantName");
  }

  // A skipped month cannot take its number once the same tenant has a later payment: that one already has it, and the cycle (and
  // its hike) would run one payment late from then on. This holds whatever the request asks for: a New tenant of the same name, or
  // a Replace that starts the numbers again at 1 in front of that payment. A month that keeps the number it has is let through.
  const keepsNumber = existing != null && sameTenantName(existing.tenant, tenant) && existing.count === count;
  // Nor is there a clash when this is the tenant's first entry and their later one is past 1: those numbers were typed in the Sheet
  // part-way through a cycle. Undoing them to log them again would start them at 1 and lose them, so they are left alone.
  const hadEntry = loaded.rows.some((row) => {
    const entry = row.entries.get(portion.id);
    return entry != null && compareYm(row.month, input.month) <= 0 && sameTenantName(entry.tenant, tenant);
  });
  // The number continues the one before it (not a New tenant, not the start of a new cycle): a later number above it fits.
  const continuesCount = newTenant === undefined && !existing && prior != null && count > prior.count;
  const later = findNextEntry(loaded.rows, portion.id, input.month);
  const beforeTypedNumbers = !hadEntry && later !== null && later.count > count;
  if (!keepsNumber && !beforeTypedNumbers && hasLaterEntryOfTenant(loaded.rows, portion.id, input.month, tenant, continuesCount ? count : undefined)) {
    throw conflict(LATER_ENTRY_LOG_REASON);
  }

  // The total's style (formula or typed value) is read from the row being written;
  // for a new month that is the last month row, which the new row is cloned from.
  const totalRow = monthRow ? monthRow.rowNumber : loaded.layout.lastDataRow;
  const typedTotal = await typedTotalCol(ctx, loaded.layout, totalRow);
  const rowNumber = await ensureMonthRow(ctx, loaded, input.month, typedTotal);
  const cols = columnsOf(loaded.layout, portion.id);

  const cells: WrittenCell[] = [
    { col: cols.tenant, value: tenant },
    { col: cols.count, value: count },
    { col: cols.amount, value: input.amount },
  ];
  if (typedTotal !== null) {
    const others = loaded.portions
      .filter((p) => p.id !== portion.id)
      .map((p) => monthRow?.entries.get(p.id)?.amount);
    cells.push({ col: typedTotal, value: sumAmounts(others) + input.amount });
  }
  await writeEntryCells(ctx, rowNumber, cells, existing, UNCONFIRMED_SAVE_MESSAGE);

  const action: LogAction = existing ? "Edited" : "Logged";
  const logRow: LogRow = [
    options.now.toISOString(),
    ymKey(input.month),
    portion.name,
    tenant,
    input.amount,
    count,
    input.dateReceived,
    options.loggedBy,
    action,
  ];
  const logWritten = await appendLogRow(ctx.gateway, logRow, options.retryDelayMs ?? 400);
  const result: LogPaymentResult = { entry: { tenant, count, amount: input.amount }, logWritten, logRow };

  if (newTenant !== undefined) {
    // The payment is already saved, so a tenancy failure is reported but never undoes it.
    let written: Awaited<ReturnType<typeof recordNewTenant>> | null = null;
    try {
      // Read the Tenants tab again right before writing to it. A wrong header (even one changed since this
      // payment began) is a sheet-structure error here, and then nothing is written to the tab.
      const tenancies = await readTenancies(ctx.gateway);
      written = await recordNewTenant(
        ctx.gateway,
        tenancies,
        { portionId: portion.id, tenant: newTenant, newTenancy, dateReceived: input.dateReceived },
        { now: options.now, updatedBy: options.loggedBy },
      );
      result.tenancyWritten = true;
    } catch (error) {
      logEvent("error", "tenancy-write-failed", errorLogFields(error, "The payment was saved, but the tenancy details were not"));
      result.tenancyWritten = false;
    }
    if (written !== null) {
      // The tenancy rows are saved. Their history is added after them, and it can only fail on its own (see recordTenancyHistory).
      const { created, closed } = written;
      const stamp = { now: options.now, changedBy: options.loggedBy };
      Object.assign(
        result,
        await recordTenancyHistory(
          ctx.gateway,
          () => [
            ...(created ? tenancyLogRows({ kind: "added", after: created }, stamp) : []),
            ...closed.flatMap(({ tenancy, moveOut }) => tenancyLogRows({ kind: "closed", before: tenancy, moveOut }, stamp)),
          ],
          options.retryDelayMs ?? 400,
        ),
      );
    }
  }
  return result;
}

export type UndoPaymentInput = {
  month: YearMonth;
  portionId: string;
  /** What the person saw on screen. The undo is refused if the Sheet no longer matches. */
  expected: PortionEntry;
};

export type UndoPaymentResult = {
  removed: PortionEntry;
  logWritten: boolean;
  logRow: LogRow;
} & Partial<HistoryOutcome>;

/**
 * Clears one portion's tenant, count and amount for a month. Only the portion's
 * latest entry can be undone, and only if the Sheet still matches `expected`.
 */
export async function undoPayment(
  ctx: SheetsContext,
  input: UndoPaymentInput,
  options: LogPaymentOptions,
): Promise<UndoPaymentResult> {
  return withWriteLock(async () => {
    try {
      return await undoPaymentUnchecked(ctx, input, options);
    } finally {
      invalidateCaches(ctx);
    }
  });
}

async function undoPaymentUnchecked(
  ctx: SheetsContext,
  input: UndoPaymentInput,
  options: LogPaymentOptions,
): Promise<UndoPaymentResult> {
  validateMonth(input.month);
  const loaded = await loadSnapshot(ctx);
  const portion = loaded.portions.find((p) => p.id === input.portionId);
  if (!portion) throw unknownPortion();

  requireSingleMonthRow(loaded.rows, input.month);
  const matching = loaded.rows.filter(
    (row) => compareYm(row.month, input.month) === 0 && row.entries.get(portion.id),
  );
  const monthRow = matching[matching.length - 1];
  const existing = monthRow?.entries.get(portion.id);
  if (!monthRow || !existing) {
    throw conflict(
      `Nothing to undo. ${portion.name} has no payment recorded for ${formatMonthTitle(input.month)} any more. ${reloadThen("check the card")}`,
    );
  }
  if (!sameEntry(existing, input.expected)) {
    throw conflict(
      `${portion.name} for ${formatMonthTitle(input.month)} was changed by someone else. ${RELOAD_HINT}`,
    );
  }
  if (hasLaterEntry(loaded.rows, portion.id, input.month)) {
    throw conflict(LATER_ENTRY_REASON);
  }

  const cols = columnsOf(loaded.layout, portion.id);
  const cells: WrittenCell[] = [
    { col: cols.tenant, value: "" },
    { col: cols.count, value: "" },
    { col: cols.amount, value: "" },
  ];
  const typedTotal = await typedTotalCol(ctx, loaded.layout, monthRow.rowNumber);
  if (typedTotal !== null) {
    const others = loaded.portions
      .filter((p) => p.id !== portion.id)
      .map((p) => monthRow.entries.get(p.id)?.amount);
    cells.push({ col: typedTotal, value: sumAmounts(others) });
  }
  await writeEntryCells(ctx, monthRow.rowNumber, cells, existing, UNCONFIRMED_UNDO_MESSAGE);

  const logRow: LogRow = [
    options.now.toISOString(),
    ymKey(input.month),
    portion.name,
    existing.tenant,
    existing.amount,
    existing.count,
    "",
    options.loggedBy,
    "Undone",
  ];
  // The logs as they are before this undo's own Undone row: the requests that made the entry are those since the one before it.
  const facts = existing.count === 1 ? await readUndoFactsFresh(ctx) : NO_UNDO_FACTS;
  const logWritten = await appendLogRow(ctx.gateway, logRow, options.retryDelayMs ?? 400);
  // After the Undone row, like the tenancy work of a payment: a slow Google cannot cost the row and its retry token.
  const history = await reopenAfterUndo(ctx, loaded, portion, input.month, existing, options, facts);
  // An undo that opened no tenancy has no history: its answer has no history fields, as a plain payment's has none.
  return { removed: existing, logWritten, logRow, ...history };
}

/**
 * A New tenant closes the portion's open tenancy, and adds one of its own when details were typed. Undoing that first payment
 * must take both back, or the closed row would read as a move-out nobody recorded and hide the earlier tenant's rent, and the
 * added row would read as a tenant who lives there and make the empty months due (see takeBackNewTenant). Only a payment 1 can
 * have been a New tenant, and only a portion with a tenancy can have had one written, so an ordinary undo reads and writes
 * nothing more. It runs after the Undone row of the Payments Log is added, and the Schedule is already undone, so a failure here
 * is logged and the undo still stands, as a failed tenancy write after a payment does.
 *
 * The Tenancy Log recorded the adding and the closing, so each row that is changed back is recorded too: an Edited row for its
 * Move-out date, by the person who undid, all in one append after the write to the Tenants tab. It is bounded and never fails or
 * undoes the undo (see recordTenancyHistory). The answer is the history's outcome, or nothing when no tenancy was changed.
 */
async function reopenAfterUndo(
  ctx: SheetsContext,
  loaded: Snapshot,
  portion: PortionConfig,
  month: YearMonth,
  removed: PortionEntry,
  options: LogPaymentOptions,
  facts: UndoFacts,
): Promise<HistoryOutcome | null> {
  if (removed.count !== 1 || !loaded.tenancies.some((t) => t.portionId === portion.id)) return null;
  try {
    const requests = requestsSince(facts.payments, portion.name, month);
    if (requests.length === 0) return null;
    // Read the Tenants tab again right before writing to it: the rows to change are found where they are now.
    const tenancies = await readTenancies(ctx.gateway);
    const decision = decideUndo({
      rows: loaded.rows,
      month,
      portionId: portion.id,
      tenant: removed.tenant,
      tenancies,
      requests,
      tenancyLog: facts.tenancyLog,
      cellsToFix: loaded.cellsToFix,
    });
    const { done, notConfirmed } = await takeBackNewTenant(ctx.gateway, decision, { now: options.now, updatedBy: options.loggedBy });
    if (notConfirmed > 0) {
      logEvent("warn", "tenancy-reopen-not-confirmed", {
        message: `The payment was undone and ${notConfirmed} tenancy row(s) were written to be opened again or withdrawn, but a read back did not show it`,
      });
    }
    if (done.length === 0) return null;
    const stamp = { now: options.now, changedBy: options.loggedBy };
    return await recordTenancyHistory(
      ctx.gateway,
      () => done.flatMap(({ tenancy, moveOut }) => tenancyLogRows({ kind: "edited", before: tenancy, after: { ...tenancy, moveOut } }, stamp)),
      options.retryDelayMs ?? 400,
    );
  } catch (error) {
    logEvent("error", "tenancy-reopen-failed", errorLogFields(error, "The payment was undone, but what it did to the Tenants tab was not taken back"));
    return null;
  }
}

/** At most this many tries to add one Payments Log row in a request. */
const LOG_ATTEMPTS = 3;
/** The longest wait between two tries, whatever delay the caller asks for. */
const LOG_MAX_WAIT_MS = 1_000;
/**
 * No new try starts when the tries so far, plus the wait before it, would pass this. The request holds the
 * write lock and must finish inside maxDuration (15 s), after its own reads and writes.
 */
const LOG_BUDGET_MS = 4_000;

/**
 * Adds a row to the Payments Log. Returns false when the row is not known to be there (the owner's "Try
 * again" button takes over). The reason of every failed try goes to the server log, without the row: it holds
 * a tenant's name and amounts.
 *
 * It adds the row a second time ONLY after Google refused it for sending too many requests: that refusal
 * means nothing was done. A timeout, a 5xx, a lost connection or any other error can come back after the
 * row was already added, so trying again could put it in twice. Those stop at once (see appendWithRetry).
 */
async function appendLogRow(
  gateway: SheetsGateway,
  row: LogRow,
  retryDelayMs: number,
): Promise<boolean> {
  return appendWithRetry({
    append: () => gateway.appendRow(LOG_TAB, row),
    attempts: LOG_ATTEMPTS,
    retryDelayMs,
    maxWaitMs: LOG_MAX_WAIT_MS,
    budgetMs: LOG_BUDGET_MS,
    event: "payments-log-append-failed",
    what: (attempt) => `Payments Log: try ${attempt} of ${LOG_ATTEMPTS} did not add the row`,
  });
}

export type ActivityItem = {
  savedAt: string;
  month: string;
  portion: string;
  tenant: string;
  amount: number | null;
  count: number | null;
  dateReceived: string;
  loggedBy: string;
  /** Null for a row with no recognised action, such as one from before the Action column existed. */
  action: LogAction | null;
};

const ACTIONS: readonly LogAction[] = ["Logged", "Edited", "Undone"];

const num = (value: unknown) => (typeof value === "number" ? value : null);

/** Every Payments Log row, newest first. */
async function loadActivity(ctx: SheetsContext): Promise<ActivityItem[]> {
  await ensureTabs(ctx.gateway, ctx.scheduleTab);
  const values = await ctx.gateway.getValues(LOG_TAB, "A1:I", "UNFORMATTED_VALUE");
  const items = values
    .slice(1)
    .filter((row) => row.some((cell) => cell !== undefined && cell !== ""))
    .map((row): ActivityItem => {
      const action = ACTIONS.find((candidate) => candidate === row[8]) ?? null;
      return {
        savedAt: text(row[0]),
        month: text(row[1]),
        portion: text(row[2]),
        tenant: text(row[3]),
        amount: num(row[4]),
        count: num(row[5]),
        dateReceived: text(row[6]),
        loggedBy: text(row[7]),
        action,
      };
    });
  return items.reverse();
}

/**
 * The Payments Log rows, newest first: all of them, or the newest `limit`. The whole log is read (and kept) either way, so
 * asking for all of it costs no more than asking for a few. Rows from before "Logged by" and "Action" existed have no
 * logged-by and no action. `minFetchedAt` (ms since epoch) rejects a cached copy read before that time.
 */
export async function readActivity(
  ctx: SheetsContext,
  limit?: number,
  options: { minFetchedAt?: number } = {},
): Promise<ActivityItem[]> {
  const items = ctx.activityCache ? await ctx.activityCache.get(options.minFetchedAt) : await loadActivity(ctx);
  return items.slice(0, limit);
}

/** How many of the newest Payments Log rows a retry looks through for the row it is about to add. */
const RETRY_LOOKBACK_ROWS = 30;

/** The same entry of the log: saved at, month, portion and action match. Whoever logged it, and the amounts, do not matter. */
const sameLogEntry = (stored: unknown[], row: LogRow) =>
  text(stored[0]) === row[0] && text(stored[1]) === row[1] && text(stored[2]) === row[2] && text(stored[8]) === row[8];

/**
 * Second chance for a Payments Log row that failed after the Schedule was saved. Safe to repeat: when the newest
 * 30 rows of the log already hold this entry (an earlier try landed although it said it failed, or the same
 * retry arrived twice) it returns true and adds nothing. When the log cannot be read it cannot tell, so it adds
 * nothing and returns false: the person can try again.
 */
export async function retryLogRow(
  ctx: SheetsContext,
  row: LogRow,
  retryDelayMs = 400,
): Promise<boolean> {
  // One at a time, so two retries that arrive together cannot both find the log without the row.
  return withWriteLock(async () => {
    try {
      await ensureTabs(ctx.gateway, ctx.scheduleTab);
      let recent: unknown[][];
      try {
        recent = (await ctx.gateway.getValues(LOG_TAB, "A1:I", "UNFORMATTED_VALUE")).slice(-RETRY_LOOKBACK_ROWS);
      } catch (error) {
        logEvent(
          "error",
          "payments-log-check-failed",
          errorLogFields(error, "Payments Log: could not check whether the row is already there, so nothing was added"),
        );
        return false;
      }
      if (recent.some((stored) => sameLogEntry(stored, row))) return true;
      return await appendLogRow(ctx.gateway, row, retryDelayMs);
    } finally {
      invalidateCaches(ctx);
    }
  });
}
