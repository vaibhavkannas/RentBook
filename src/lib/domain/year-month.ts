import type { YearMonth } from "./types";

const KEY_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/;
const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
/** Days from 1899-12-30 (Google Sheets serial 0) to 1970-01-01. */
const SERIAL_UNIX_OFFSET = 25569;
const MS_PER_DAY = 86_400_000;

/**
 * The time zone every day, month and time of day in the app is read and shown in. It is written here once: wave 3 or
 * later may let the owner choose it, and then this is the one place that changes.
 */
export const APP_TIME_ZONE = "Asia/Kolkata";

/** The first and last year the app works with, for months and for dates alike. Anything else is a typing slip. */
export const FIRST_YEAR = 2000;
export const LAST_YEAR = 2100;

export function ymKey(ym: YearMonth): string {
  return `${ym.year}-${String(ym.month).padStart(2, "0")}`;
}

/** The month a "2026-10" key names, or null when it is not one, or its year is not from FIRST_YEAR to LAST_YEAR. */
export function parseYmKey(value: string): YearMonth | null {
  const match = KEY_PATTERN.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  return year < FIRST_YEAR || year > LAST_YEAR ? null : { year, month: Number(match[2]) };
}

export function compareYm(a: YearMonth, b: YearMonth): number {
  return a.year * 12 + a.month - (b.year * 12 + b.month);
}

export function addMonths(ym: YearMonth, delta: number): YearMonth {
  const index = ym.year * 12 + (ym.month - 1) + delta;
  return { year: Math.floor(index / 12), month: (index % 12) + 1 };
}

/** Serial number of the first day of the month, as Google Sheets stores dates. */
export function serialFromYm(ym: YearMonth): number {
  return Date.UTC(ym.year, ym.month - 1, 1) / MS_PER_DAY + SERIAL_UNIX_OFFSET;
}

export function ymFromSerial(serial: number): YearMonth {
  const date = new Date((Math.floor(serial) - SERIAL_UNIX_OFFSET) * MS_PER_DAY);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1 };
}

/**
 * The calendar day (YYYY-MM-DD) of a Google Sheets date serial; the time of day is dropped.
 * Null when the number cannot be a date (not finite, or a year outside 0001 to 9999).
 */
export function isoDayFromSerial(serial: number): string | null {
  if (!Number.isFinite(serial)) return null;
  const date = new Date((Math.floor(serial) - SERIAL_UNIX_OFFSET) * MS_PER_DAY);
  const year = date.getUTCFullYear();
  if (Number.isNaN(year) || year < 1 || year > 9999) return null;
  const pad = (value: number, width: number) => String(value).padStart(width, "0");
  return `${pad(year, 4)}-${pad(date.getUTCMonth() + 1, 2)}-${pad(date.getUTCDate(), 2)}`;
}

/** Calendar month that `now` falls in, for the given IANA time zone. */
export function currentYm(now: Date, timeZone = APP_TIME_ZONE): YearMonth {
  const [year, month] = todayIso(now, timeZone).split("-").map(Number);
  return { year, month };
}

/** Calendar day of `now` as YYYY-MM-DD in the given IANA time zone. */
export function todayIso(now: Date, timeZone = APP_TIME_ZONE): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function isValidIsoDay(value: string): boolean {
  const match = DAY_PATTERN.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** Milliseconds at UTC midnight of a real day. Throws when the text is not a real YYYY-MM-DD day (it is never quoted: it may be typed by hand). */
function utcMidnight(iso: string): number {
  if (!isValidIsoDay(iso)) throw new RangeError("Expected a real day written YYYY-MM-DD.");
  const [year, month, day] = iso.split("-").map(Number);
  return Date.UTC(year, month - 1, day);
}

/**
 * Whole days from one calendar day (YYYY-MM-DD) to another: negative when `toIso` is earlier. Counted through UTC midnights,
 * so the machine's time zone and daylight saving cannot move it. Throws a RangeError for a value that is not a real day:
 * check text typed by hand with `isValidIsoDay` first.
 */
export function daysBetween(fromIso: string, toIso: string): number {
  return (utcMidnight(toIso) - utcMidnight(fromIso)) / MS_PER_DAY;
}

/** The calendar day `n` whole days after `iso` (before it when `n` is negative). Throws a RangeError when `iso` is not a real day, `n` is not a whole number, or the answer's year is not four digits. */
export function addDays(iso: string, n: number): string {
  if (!Number.isInteger(n)) throw new RangeError("Expected a whole number of days.");
  const date = new Date(utcMidnight(iso) + n * MS_PER_DAY);
  const pad = (value: number, width: number) => String(value).padStart(width, "0");
  const result = `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1, 2)}-${pad(date.getUTCDate(), 2)}`;
  if (!isValidIsoDay(result)) throw new RangeError("The day is out of range.");
  return result;
}

/** The first day of the month, YYYY-MM-01. */
export function firstDayOf(ym: YearMonth): string {
  return `${ymKey(ym)}-01`;
}

const LONG_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

export function monthName(month: number, long: boolean): string {
  const name = LONG_NAMES[month - 1];
  return long ? name : name.slice(0, 3);
}

/** The full English name when `name` is one. Used to tell "September" (long style) from "Sept" (short). */
export function isFullMonthName(name: string): boolean {
  return LONG_NAMES.some((long) => long.toLowerCase() === name.toLowerCase());
}

/**
 * 1 to 12 for an English month name or a prefix of one of at least three letters, with an optional trailing
 * dot: "Sep", "Sept", "sept.", "September". Three letters tell every month apart.
 */
export function monthIndexFromName(name: string): number | null {
  const lower = name.toLowerCase().replace(/\.$/, "");
  if (lower.length < 3) return null;
  const index = LONG_NAMES.findIndex((long) => long.toLowerCase().startsWith(lower));
  return index === -1 ? null : index + 1;
}
