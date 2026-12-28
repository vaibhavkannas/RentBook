import { validation } from "@/lib/errors";
import { wholeRupeesMessage } from "@/lib/format";
import { cleanText, MAX_NAME_LENGTH, requireDay } from "./input-rules";
import { addDays, isValidIsoDay } from "./year-month";

/** What became of a tenant's advance. */
export const ADVANCE_STATUSES = ["Held", "Refunded", "Adjusted"] as const;
export type AdvanceStatus = (typeof ADVANCE_STATUSES)[number];

export const isAdvanceStatus = (value: unknown): value is AdvanceStatus =>
  ADVANCE_STATUSES.some((status) => status === value);

export type Tenancy = {
  /** 1-based row in the Tenants tab. Not stored. */
  rowNumber: number;
  id: string;
  portionId: string;
  tenant: string;
  phone: string;
  moveIn: string; // YYYY-MM-DD
  agreementEnd: string; // YYYY-MM-DD or ""
  advance: number | null;
  advanceDate: string; // YYYY-MM-DD or ""
  advanceStatus: AdvanceStatus | null;
  refund: number | null;
  deductions: number | null;
  notes: string;
  moveOut: string; // YYYY-MM-DD or "" while current
  updatedBy: string;
  updatedAt: string; // ISO timestamp
};

/** What a portion card needs. */
export type TenancySummary = Pick<
  Tenancy,
  "id" | "phone" | "moveIn" | "agreementEnd" | "advance" | "advanceStatus" | "updatedAt"
>;

/** Fields a person can enter when creating or editing a tenancy. */
export type TenancyFields = {
  phone?: string;
  moveIn: string;
  agreementEnd?: string;
  advance?: number | null;
  advanceDate?: string;
  notes?: string;
};

/** The most one amount of rent, advance, refund or deduction may be, in whole rupees. */
export const MAX_RUPEES = 10_000_000;

export const MAX_PHONE_LENGTH = 30;
export const MAX_NOTES_LENGTH = 500;

/** Whether two tenant names are the same person's name: surrounding spaces and case are ignored. */
export function sameTenantName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** The last row of the portion that has no move-out date, or null. */
export function currentTenancy(all: Tenancy[], portionId: string): Tenancy | null {
  for (let index = all.length - 1; index >= 0; index--) {
    const candidate = all[index];
    if (candidate.portionId === portionId && candidate.moveOut === "") return candidate;
  }
  return null;
}

/**
 * The Move-out date of a tenancy that never began: the New tenant that added it was undone. No row is ever deleted, so the row
 * is closed on the day before its own move-in. No other write can give that pair of days (a move-out is never before the
 * move-in), so `isWithdrawn` tells it from a tenant who moved in and left, even on the same day.
 */
export const withdrawnMoveOut = (moveIn: string): string => addDays(moveIn, -1);

/** Whether the tenancy never began (see `withdrawnMoveOut`): it says nothing of who lived there, or who left. */
export function isWithdrawn(t: Pick<Tenancy, "moveIn" | "moveOut">): boolean {
  return isValidIsoDay(t.moveIn) && isValidIsoDay(t.moveOut) && t.moveOut < t.moveIn && t.moveOut === withdrawnMoveOut(t.moveIn);
}

/**
 * Whether the tenancy's Move-out date is still to come (after `today`, YYYY-MM-DD, India time) for a tenant who has details on
 * file (a real Move-in): the tenant still lives there. A tenant moves out from the day of their date, so on it they are past.
 * A tenancy that never began (see `isWithdrawn`) and a move-out recorded without details (no Move-in) are not leaving: the first
 * says nothing of anyone, the second has no details to keep showing.
 */
export function isLeaving(t: Pick<Tenancy, "moveIn" | "moveOut">, today: string): boolean {
  return isValidIsoDay(t.moveIn) && isValidIsoDay(t.moveOut) && t.moveOut > today && !isWithdrawn(t);
}

/**
 * The tenant of the portion who is still there but has a Move-out date after `today`: the last such row, and only when the portion
 * has no open tenancy (a row with no Move-out, which is the tenant who is there now). Null otherwise. The tenant page keeps this
 * tenant as the current one until their day, and `pastTenancies` leaves them out until then.
 *
 * Given `scheduleTenant` (the tenant the Schedule's latest entry names, null for none) only a row of that tenant counts, matched like
 * everywhere else (only case and surrounding spaces are ignored): a later leaving row of someone else (a New tenant that was undone) does not
 * take the place of the tenant the Schedule names.
 */
export function leavingTenancy(
  all: Tenancy[],
  portionId: string,
  today: string,
  scheduleTenant?: string | null,
): Tenancy | null {
  if (currentTenancy(all, portionId) !== null) return null;
  if (scheduleTenant === null) return null;
  for (let index = all.length - 1; index >= 0; index--) {
    const candidate = all[index];
    if (candidate.portionId !== portionId || !isLeaving(candidate, today)) continue;
    if (scheduleTenant === undefined || sameTenantName(candidate.tenant, scheduleTenant)) return candidate;
  }
  return null;
}

/**
 * Closed tenancies of the portion, newest move-out first; equal dates put the higher row first. Given `today`, the tenant who is
 * still leaving (see `leavingTenancy`, with the same `scheduleTenant`) is not past yet and is left out.
 */
export function pastTenancies(all: Tenancy[], portionId: string, today?: string, scheduleTenant?: string | null): Tenancy[] {
  const leaving = today === undefined ? null : leavingTenancy(all, portionId, today, scheduleTenant);
  return all
    .filter((t) => t.portionId === portionId && t.moveOut !== "" && t !== leaving)
    .sort((a, b) => {
      if (a.moveOut !== b.moveOut) return a.moveOut < b.moveOut ? 1 : -1;
      return b.rowNumber - a.rowNumber;
    });
}

export function summarize(t: Tenancy): TenancySummary {
  return {
    id: t.id,
    phone: t.phone,
    moveIn: t.moveIn,
    agreementEnd: t.agreementEnd,
    advance: t.advance,
    advanceStatus: t.advanceStatus,
    updatedAt: t.updatedAt,
  };
}

/** "t-" then a random UUID: two tenancies saved at the same moment, from any server, never share an id. */
export function newTenancyId(): string {
  return `t-${crypto.randomUUID()}`;
}

/** Returns cleaned fields or throws validation() with a clear message. */
export function validateTenancyFields(
  fields: TenancyFields,
): Required<Omit<TenancyFields, "advance">> & { advance: number | null } {
  // A phone is one line of free text.
  const phone = cleanText(fields.phone, "Phone", { max: MAX_PHONE_LENGTH });

  const moveIn = (fields.moveIn ?? "").trim();
  requireDay(moveIn, "Move-in date");

  const agreementEnd = (fields.agreementEnd ?? "").trim();
  if (agreementEnd !== "") {
    requireDay(agreementEnd, "Agreement end");
    if (agreementEnd < moveIn) {
      throw validation("Agreement end cannot be before the move-in date.");
    }
  }

  const advanceDate = (fields.advanceDate ?? "").trim();
  if (advanceDate !== "") requireDay(advanceDate, "Advance date");

  const advance = fields.advance ?? null;
  if (
    advance !== null &&
    !(typeof advance === "number" && Number.isInteger(advance) && advance >= 0 && advance <= MAX_RUPEES)
  ) {
    throw validation(wholeRupeesMessage("Advance", 0, MAX_RUPEES));
  }

  const notes = cleanText(fields.notes, "Notes", { max: MAX_NOTES_LENGTH, allowNewlines: true });

  return { phone, moveIn, agreementEnd, advance, advanceDate, notes };
}

/** The tenant name as it will be stored: trimmed, 1 to 60 characters, on one line. */
export function validateTenantName(name: string): string {
  return cleanText(name, "Tenant name", { max: MAX_NAME_LENGTH, required: true });
}
