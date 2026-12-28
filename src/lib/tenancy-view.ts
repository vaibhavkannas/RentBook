import { isWithdrawn, sameTenantName, type Tenancy } from "@/lib/domain/tenancy";
import { formatDay, formatRupees, formatSavedAt } from "@/lib/format";

/** The words the tenant details page shows about a tenancy, kept here so they can be tested. */

/** "₹ 20,000 · Held · paid 10 Jan 2026", or null when there is no advance. */
export function advanceSummary(t: Pick<Tenancy, "advance" | "advanceStatus" | "advanceDate">): string | null {
  if (t.advance === null) return null;
  const parts = [formatRupees(t.advance)];
  if (t.advanceStatus) parts.push(t.advanceStatus);
  const paid = t.advanceDate.trim();
  if (paid !== "") parts.push(`paid ${formatDay(paid)}`);
  return parts.join(" · ");
}

/**
 * "15 Jan 2026 to 30 Sep 2026", or "From 15 Jan 2026" while the tenancy is current. A missing day is a dash. A tenancy whose New
 * tenant was undone never began: its days (the second is before the first) are not shown.
 */
export function tenancyPeriod(moveIn: string, moveOut: string): string {
  if (isWithdrawn({ moveIn: moveIn.trim(), moveOut: moveOut.trim() })) return "Did not move in (New tenant undone)";
  const from = moveIn.trim() === "" ? "—" : formatDay(moveIn.trim());
  const to = moveOut.trim();
  return to === "" ? `From ${from}` : `${from} to ${formatDay(to)}`;
}

/** What happened to the money of a past tenancy: "Advance ₹ 20,000 · Adjusted · Refund ₹ 15,000 · Deductions ₹ 5,000". */
export function advanceOutcome(
  t: Pick<Tenancy, "advance" | "advanceStatus" | "refund" | "deductions">,
): string | null {
  const parts: string[] = [];
  if (t.advance !== null) {
    parts.push(`Advance ${formatRupees(t.advance)}`);
    if (t.advanceStatus) parts.push(t.advanceStatus);
  }
  if (t.refund !== null) parts.push(`Refund ${formatRupees(t.refund)}`);
  if (t.deductions !== null) parts.push(`Deductions ${formatRupees(t.deductions)}`);
  return parts.length === 0 ? null : parts.join(" · ");
}

/**
 * A tel: link for a phone number, or null when it has no digits. A field that holds several numbers links the first one.
 * A newline, "|", "&" or a slash with spaces around it always divides two numbers. A slash, comma, semicolon or the word
 * "or"/"and" divides them only when the digits on both sides could be a whole number (at least 7 each), the next part
 * begins with a plus or a zero (country or trunk prefix), or the next part is text: otherwise it is inside one number
 * ("98765/43210", "98765,43210") and all of its digits are linked. A dash never divides. Only digits and a plus in front of
 * them are kept, so text typed by hand into the Sheet cannot change what the link does.
 */
export function phoneHref(phone: string): string | null {
  const pieces = phone.split(/(\s*[\r\n|&]\s*|\s\/\s|\s+(?:or|and)\s+|[/,;])/i);
  const digits = (text: string) => text.replace(/\D/g, "").length;
  let first = pieces[0];
  for (let i = 1; i < pieces.length; i += 2) {
    const sep = pieces[i];
    const next = pieces[i + 1];
    if (digits(first) === 0) {
      first = next;
      continue;
    }
    const hard = /[\r\n|&]/.test(sep) || /^\s\/\s$/.test(sep);
    const soft =
      digits(first) >= 7 && (digits(next) >= 7 || /^\s*[+0]/.test(next) || (/[a-z]/i.test(next) && digits(next) < 7));
    if (hard || soft) break;
    first += next;
  }
  if (!/\d/.test(first)) return null;
  return `tel:${/^\D*\+/.test(first) ? "+" : ""}${first.replace(/\D/g, "")}`;
}

/** "owner@example.com · 5 Oct, 10:00 am" (India time), with the year when it is not the year of `now`. */
export function lastUpdatedText(t: Pick<Tenancy, "updatedBy" | "updatedAt">, now: Date = new Date()): string {
  const by = t.updatedBy.trim();
  const at = t.updatedAt.trim();
  if (by === "" && at === "") return "Not recorded";
  if (at === "") return by;
  const when = formatSavedAt(at, now);
  return by === "" ? when : `${by} · ${when}`;
}

/** Under "What happened to the advance?" in the move-out form. */
export const MOVE_OUT_OUTCOME_HINT =
  "Refunded: given back to the tenant. Adjusted: used against rent or damage. Held: still kept.";

/** Under the Refund and Deductions fields of the move-out form. */
export const MOVE_OUT_RUPEES_HINT = "Whole rupees, leave blank if none.";

/** Under the Refund or Deductions field when an amount is already recorded: blank keeps it, a typed value replaces it. */
export function recordedAmountHint(recorded: number): string {
  return `Whole rupees. Leave blank to keep ${formatRupees(recorded)} as recorded. Type an amount to replace it.`;
}

/** The line under the "Add details" heading: whose details these are, and where a different tenant is added. */
export function addDetailsHint(scheduleTenant: string): string {
  return `Adding details for ${scheduleTenant}. A new tenant is added with New tenant on the month screen.`;
}

/**
 * A short note for the "Add details" form of a portion that has no current tenancy: either earlier details for
 * another tenant name will be closed by saving, or the same tenant already moved out. Null when there is nothing to say.
 */
export function noCurrentTenancyNote(input: {
  scheduleTenant: string | null;
  mismatched: Pick<Tenancy, "tenant"> | null;
  /** The most recent past tenancy of the portion. */
  lastPast: Pick<Tenancy, "tenant" | "moveOut"> | undefined;
  /** The portion shows as Vacant: saving details for the tenant who left then ends the vacancy from their move-in month, and the note says so. */
  vacant?: boolean;
  /** Today (YYYY-MM-DD). A move-out dated after it has not happened: the note says the tenant will move out, and claims no vacancy. */
  today?: string;
}): string | null {
  if (input.mismatched) {
    return `Earlier details for ${input.mismatched.tenant} will be marked as moved out when you save.`;
  }
  const { scheduleTenant, lastPast } = input;
  if (scheduleTenant !== null && lastPast && sameTenantName(lastPast.tenant, scheduleTenant)) {
    const start = `Saving details here starts a new tenancy for ${scheduleTenant}.`;
    if (input.today !== undefined && lastPast.moveOut > input.today) {
      return `${scheduleTenant} will move out on ${formatDay(lastPast.moveOut)}. ${start}`;
    }
    const note = `${scheduleTenant} moved out on ${formatDay(lastPast.moveOut)}. ${start}`;
    return input.vacant ? `${note} The portion then stops showing as Vacant from the month of the move-in date.` : note;
  }
  return null;
}

/** Under "Move out" for details on file: who, and what it does to the portion on the month screen. */
export function moveOutHint(tenant: string, portion: string): string {
  return `Record that ${tenant} has moved out. ${portion} shows as Vacant from the first month that starts on or after the move-out date, until you add a new tenant. Payments already in your Schedule stay.`;
}

/** Under "Move out" for a tenant whose move-out date is still to come: the date can be changed until the day. */
export function changeMoveOutHint(tenant: string, portion: string, moveOut: string): string {
  return `${tenant} is still there and moves out on ${formatDay(moveOut)}. Change the date if it moves; ${portion} shows as Vacant from the first month that starts on or after it. ${tenant} is listed under Past tenants from that day.`;
}

/** The one-tap confirmation of Cancel move-out: the tenant stays and the date goes. */
export function cancelMoveOutText(
  tenant: string,
  moveOut: string,
  recorded?: { advanceStatus: string | null; refund: number | null; deductions: number | null },
): string {
  const base = `${tenant} stays. The move-out date ${formatDay(moveOut)} is removed.`;
  const kept =
    recorded !== undefined &&
    ((recorded.advanceStatus !== null && recorded.advanceStatus !== "Held") || (recorded.refund ?? 0) > 0 || (recorded.deductions ?? 0) > 0);
  return kept ? `${base} ${CANCEL_MOVE_OUT_KEPT_NOTE}` : base;
}

/** Added to the Cancel move-out confirmation when the move-out already recorded an advance outcome, a refund or deductions. */
export const CANCEL_MOVE_OUT_KEPT_NOTE =
  "The advance outcome and the refund and deductions already recorded stay as they are; change them in the Sheet if the money was not paid.";

/** The line under the tenant's name while their move-out date has not come: "Moves out 15 Mar 2027". */
export const movesOutText = (moveOut: string): string => `Moves out ${formatDay(moveOut)}`;

/** Under "Move out" for a tenant the Schedule names but who has no details on file. */
export function recordMoveOutHint(tenant: string): string {
  return `Record that ${tenant} has moved out. You don't need to add their details first.`;
}

/**
 * Above "Current tenancy" when the portion's last tenant has moved out: since when, and where the next tenant is added. A
 * move-out dated after `today` has not happened yet: it says when the tenant moves out, and does not invite adding the next one.
 * New tenant leaves a switched-off portion out, so for one (`inactive`) the note says to switch it on first.
 */
export function vacantSinceNote(since: string, today: string, inactive = false): string {
  if (since > today) return `Moves out on ${formatDay(since)}.`;
  const next = inactive
    ? "Switch the portion on in Portion settings, then add the next tenant with New tenant on the month screen."
    : "Add the next tenant with New tenant on the month screen.";
  return `Vacant since ${formatDay(since)}. ${next}`;
}
