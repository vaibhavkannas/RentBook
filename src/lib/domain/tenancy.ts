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
 * The tenancies as they would be if `tenant`'s first payment on the portion were undone, as far as the Tenants tab alone can tell:
 * the open tenancy of that name was added with the payment, so it goes, and what was closed in the same save is open again. The
 * undo itself (`takeBackNewTenant` in tenancy-writes.ts) also reads the logs, so it can tell details that were added later, or a
 * New tenant with no details; this only says what to show until the page has loaded again, and nothing is written from it.
 */
export function withoutNewTenant(all: Tenancy[], portionId: string, tenant: string, neverCame: boolean): Tenancy[] {
  const open = all.filter((t) => t.portionId === portionId && t.moveOut === "" && isValidIsoDay(t.moveIn) && sameTenantName(t.tenant, tenant));
  const stamped = (t: Tenancy) => t.updatedAt !== "" && all.some((other) => other.portionId === portionId && other.moveOut !== "" && other.updatedAt === t.updatedAt && other.updatedBy === t.updatedBy);
  // A tenant the Schedule names elsewhere did come: only the row saved in the same save as a closing (details typed with the New
  // tenant) is the payment's own. One who never came loses every open row of that name, as the server does.
  const added = neverCame ? open : open.filter(stamped);
  if (added.length === 0) return all;
  const sameSave = (t: Tenancy) => added.some((a) => a.updatedAt !== "" && a.updatedAt === t.updatedAt && a.updatedBy === t.updatedBy);
  return all
    .filter((t) => !added.includes(t))
    .map((t) => (t.portionId === portionId && t.moveOut !== "" && sameSave(t) ? { ...t, moveOut: "" } : t));
}

/** Closed tenancies of the portion, newest move-out first; equal dates put the higher row first. */
export function pastTenancies(all: Tenancy[], portionId: string): Tenancy[] {
  return all
    .filter((t) => t.portionId === portionId && t.moveOut !== "")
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
