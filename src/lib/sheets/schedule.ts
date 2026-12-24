import {
  detectMonthCodec,
  readMonth,
  type MonthCodec,
} from "@/lib/domain/month-codec";
import type { CellToFix, PortionConfig, PortionEntry, ScheduleRow, YearMonth } from "@/lib/domain/types";
import { compareYm } from "@/lib/domain/year-month";
import { BRAND } from "@/lib/brand";
import { sheetStructure } from "@/lib/errors";
import { colLetter } from "./a1";
import { isBlankCell, lengthOf } from "./cells";
import { findHeader, headerKey } from "./headers";

export type ScheduleLayout = {
  /** 1-based row number of the header row. */
  headerRow: number;
  monthCol: number;
  /** The monthly total column, or null when the app was told of none (no TOTAL_HEADER): then no total is ever written. */
  totalCol: number | null;
  /**
   * By portion id. A Map, because ids are typed by hand and `__proto__` or `constructor` must be plain ids. A switched-off portion
   * whose columns were deleted has no entry here, and no entries in any row either.
   */
  portionCols: Map<string, { tenant: number; count: number; amount: number }>;
  /** The style of the bottom-most month cell (with the names above it when that is a May, which is short and long at once): used only to write a new month row, never to read. */
  codec: MonthCodec;
  /** 1-based row number of the last row holding a month. */
  lastDataRow: number;
};

const HEADER_SEARCH_ROWS = 25;

const MESSAGE_CELL_LENGTH = 40;

/** Control characters, line and paragraph separators, and invisible text-direction marks. */
const isUnprintable = (code: number) =>
  code <= 0x1f ||
  (code >= 0x7f && code <= 0x9f) ||
  (code >= 0x200b && code <= 0x200f) ||
  (code >= 0x2028 && code <= 0x202e) ||
  (code >= 0x2060 && code <= 0x2064) ||
  (code >= 0x2066 && code <= 0x2069) ||
  code === 0xfeff;

/**
 * A cell's text as it is safe to show inside an error message: each run of unprintable characters (line breaks,
 * tabs, other control or text-direction characters) becomes one space, then the text is cut to 40 characters so
 * a long note cannot flood the message. The cell is typed by hand and the message reaches the owner's screen, which
 * cannot be broken up by what is in it. It is for the screen only: the server log never carries the text of a cell, so an
 * error that quotes one gives the log its own words (see `sheetStructure`).
 */
export function shorten(text: string): string {
  let plain = "";
  let gap = false;
  for (const char of text) {
    if (isUnprintable(char.charCodeAt(0))) {
      gap = true;
      continue;
    }
    plain += gap ? ` ${char}` : char;
    gap = false;
  }
  plain = plain.trim();
  return plain.length > MESSAGE_CELL_LENGTH ? `${plain.slice(0, MESSAGE_CELL_LENGTH)}...` : plain;
}

/**
 * The Tenant, Count and Amount columns of a portion. Every portion given to parseSchedule has them, or the parse is refused,
 * except a switched-off portion whose columns were deleted.
 */
export function columnsOf(layout: ScheduleLayout, portionId: string) {
  const cols = layout.portionCols.get(portionId);
  if (!cols) {
    throw sheetStructure(
      `The Schedule tab has no columns for the portion "${portionId}".`,
      `The Schedule tab has no columns for a portion (its id has ${lengthOf(portionId)}).`,
    );
  }
  return cols;
}

/** What a header is looked for in, for the message that says it is missing: a portion's headers come from Settings, the total's from TOTAL_HEADER. */
type HeaderSource = "month" | "settings" | "total";

const WHERE_TO_LOOK: Record<HeaderSource, string> = {
  month: ".",
  settings: " and in the Settings tab.",
  total: " and in TOTAL_HEADER.",
};

/**
 * The column of a header, or an error in words. `headerRow` is the header row's 1-based number, for the message, and `source`
 * says where else to check the spelling. The header's text is typed by hand, so it is shortened before it is quoted, and the
 * log gets `what` in its place: which header it is ("the Count header of portion 2").
 */
function findColumn(headers: unknown[], name: string, headerRow: number, source: HeaderSource, what: string): number {
  const found = findHeader(headers, name);
  if ("index" in found) return found.index;
  if (found.problem === "duplicate") {
    throw sheetStructure(
      `Header "${shorten(name)}" appears more than once in the Schedule tab.`,
      `Schedule row ${headerRow}: ${what} (${lengthOf(name)}) appears more than once.`,
    );
  }
  throw sheetStructure(
    `Header "${shorten(name)}" was not found in the Schedule tab. Check the spelling in the Schedule header row (row ${headerRow})${WHERE_TO_LOOK[source]}`,
    `Schedule row ${headerRow}: ${what} (${lengthOf(name)}) was not found.`,
  );
}

/** 0-based index of the row that holds the "Month" header, or -1. */
export function findHeaderRowIndex(values: unknown[][]): number {
  return values
    .slice(0, HEADER_SEARCH_ROWS)
    .findIndex((row) => row.some((cell) => headerKey(cell) === "month"));
}

/**
 * The months that are on two or more rows, in the order they first appear, each with its 1-based row numbers. The app reads such a
 * month by one rule (the lower row wins) but does not write to it: which row the owner means is not for the app to say.
 */
export function duplicateMonths(rows: readonly ScheduleRow[]): { month: YearMonth; rows: number[] }[] {
  const found: { month: YearMonth; rows: number[] }[] = [];
  for (const { month, rowNumber } of rows) {
    const seen = found.find((item) => compareYm(item.month, month) === 0);
    if (seen) seen.rows.push(rowNumber);
    else found.push({ month, rows: [rowNumber] });
  }
  return found.filter((item) => item.rows.length > 1);
}

/** Something that was meant as a number and is not one: "5,450", "5450 (part)", "#REF!". A dash or a word ("Vacant") says there is none. */
const looksLikeNumber = (cell: unknown) => typeof cell !== "number" && /\d|^\s*#/.test(String(cell ?? ""));

/** Which of a portion's Count and Amount cells in a month row keep it from being a payment: see CellToFix. */
function columnsToFix(raw: unknown[], cols: { tenant: number; count: number; amount: number }): number[] {
  // A vacant month typed by hand, with no tenant: a zero, a blank or a dash in both cells says there is no payment, as an empty one does.
  const emptyish = (cell: unknown) => cell === 0 || (typeof cell !== "number" && /^\s*[-–—]*\s*$/.test(String(cell ?? "")));
  if (emptyish(raw[cols.tenant]) && emptyish(raw[cols.count]) && emptyish(raw[cols.amount])) return [];
  const notNumbers = [cols.count, cols.amount].filter((col) => typeof raw[col] !== "number");
  // With one of the two a number, the other should be one, whatever is in it.
  return notNumbers.length === 1 ? notNumbers : notNumbers.filter((col) => looksLikeNumber(raw[col]));
}

/**
 * Reads the Schedule tab's raw values (unformatted) into a layout plus one
 * ScheduleRow per month row. Throws a sheet-structure error rather than
 * guessing when a header or the Month format is not as expected.
 * A count or an amount that is not a number is no payment; the ones that were meant as one are in `cellsToFix` (left out when
 * there are none).
 */
export function parseSchedule(
  values: unknown[][],
  portions: PortionConfig[],
  totalHeader: string | null,
): { layout: ScheduleLayout; rows: ScheduleRow[]; cellsToFix?: CellToFix[] } {
  const headerIndex = findHeaderRowIndex(values);
  if (headerIndex === -1) {
    throw sheetStructure('No header row containing "Month" was found in the Schedule tab.');
  }
  const headers = values[headerIndex];
  const headerRow = headerIndex + 1;
  const monthCol = findColumn(headers, "Month", headerRow, "month", "the Month header");
  const totalCol = totalHeader === null ? null : findColumn(headers, totalHeader, headerRow, "total", "the header in TOTAL_HEADER");

  const portionCols: ScheduleLayout["portionCols"] = new Map();
  for (const [at, portion] of portions.entries()) {
    // A portion that is switched off may have had its columns deleted (its history is then the owner's to keep elsewhere): with
    // all three headers gone it has no columns and no entries. Some of them gone is still a mistake, and so is a portion that is on.
    if (
      portion.inactive &&
      [portion.tenantHeader, portion.countHeader, portion.amountHeader].every((name) => {
        const found = findHeader(headers, name);
        return "problem" in found && found.problem === "missing";
      })
    ) {
      continue;
    }
    portionCols.set(portion.id, {
      tenant: findColumn(headers, portion.tenantHeader, headerRow, "settings", `the Tenant header of portion ${at + 1}`),
      count: findColumn(headers, portion.countHeader, headerRow, "settings", `the Count header of portion ${at + 1}`),
      amount: findColumn(headers, portion.amountHeader, headerRow, "settings", `the Amount header of portion ${at + 1}`),
    });
  }
  // Two Settings rows naming the same header would make two portions share cells.
  const owner = new Map<number, string>([[monthCol, "Month"]]);
  if (totalCol !== null && totalHeader !== null) owner.set(totalCol, totalHeader);
  for (const [id, cols] of portionCols) {
    for (const col of [cols.tenant, cols.count, cols.amount]) {
      const other = owner.get(col);
      if (other !== undefined) {
        throw sheetStructure(
          `Portion "${id}" and "${shorten(other)}" both use the column headed "${shorten(String(headers[col]))}". Fix the header names in the Settings tab.`,
          `Schedule row ${headerRow}, column ${colLetter(col)}: the header there (${lengthOf(headers[col])}) is used more than once in the Settings tab.`,
        );
      }
      owner.set(col, id);
    }
  }

  // Every Month cell is read on its own, so dates and text may be mixed. The bottom-most readable cell
  // only decides the style of a NEW month row (see `layout.codec`).
  const dataRows = values.slice(headerIndex + 1);
  const months = dataRows.map((raw) => readMonth(raw[monthCol]));
  const lastMonthIndex = months.findLastIndex((month) => month !== null);
  if (lastMonthIndex === -1) {
    throw sheetStructure("The Schedule tab has no month rows yet. Type this month's row, with each portion's tenant, count and amount, then try again.");
  }
  const monthCells = dataRows.map((raw) => raw[monthCol]);
  const codec = detectMonthCodec(monthCells[lastMonthIndex], monthCells.slice(0, lastMonthIndex).reverse());
  // A cell with something in it that is not a month, inside the table, would silently drop that row's
  // payments. Below the last month row it is a footer such as "Total", and is ignored.
  months.slice(0, lastMonthIndex).forEach((month, offset) => {
    const cell = dataRows[offset][monthCol];
    if (month === null && !isBlankCell(cell)) {
      throw sheetStructure(
        `Row ${headerIndex + 2 + offset} of the Schedule tab has "${shorten(String(cell))}" in the Month column, which ${BRAND.name} cannot read as a month. Change it to a month such as "Oct-26", or clear the cell.`,
        `Schedule row ${headerIndex + 2 + offset}, column ${colLetter(monthCol)}: the Month cell is not a month (${lengthOf(cell)}).`,
      );
    }
  });

  const rows: ScheduleRow[] = [];
  const cellsToFix: CellToFix[] = [];
  dataRows.forEach((raw, offset) => {
    const month = months[offset];
    if (!month) return;
    const rowNumber = headerIndex + 2 + offset;
    const entries = new Map<string, PortionEntry | null>();
    for (const [id, cols] of portionCols) {
      const count = raw[cols.count];
      const amount = raw[cols.amount];
      entries.set(
        id,
        typeof count === "number" && typeof amount === "number"
          ? { tenant: String(raw[cols.tenant] ?? "").trim(), count, amount }
          : null,
      );
      for (const col of columnsToFix(raw, cols)) cellsToFix.push({ cell: `${colLetter(col)}${rowNumber}`, month, portionId: id });
    }
    rows.push({ rowNumber, month, entries });
  });

  const lastDataRow = rows.length > 0 ? rows[rows.length - 1].rowNumber : headerIndex + 1;
  return {
    layout: { headerRow, monthCol, totalCol, portionCols, codec, lastDataRow },
    rows,
    ...(cellsToFix.length > 0 ? { cellsToFix } : {}),
  };
}
