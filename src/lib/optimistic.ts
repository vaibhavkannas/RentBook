import { LATER_ENTRY_REASON, monthTotals, rentReference } from "@/lib/domain/month-view";
import { sameTenantName } from "@/lib/domain/tenancy";
import type { MonthView, PortionCard, PortionEntry } from "@/lib/domain/types";

/**
 * What the month screen shows while a change is on its way to the Sheet. A card is changed on the screen at once (a payment
 * is logged, an amount edited, a payment undone, a tenant added), marked "Saving", and the request is sent. When the server
 * answers, the screen asks for the real data and drops the change when it arrives; when the request fails, the change is
 * rolled back. Everything here is pure, so the figures and the lifecycle can be tested; the screen only holds the overlay.
 */

export type Change =
  | { kind: "log"; portionId: string; amount: number }
  /** `entry` is the payment being edited, as the person saw it: the card from the server may not have it yet (a payment just logged). */
  | { kind: "edit"; portionId: string; amount: number; entry?: PortionEntry }
  | { kind: "undo"; portionId: string }
  | { kind: "new-tenant"; portionId: string; tenant: string; amount: number };

/** The card paid with `entry`, measured as the server measures it. It keeps `next`, as a paid card from the server does. */
function paidWith(card: PortionCard, entry: PortionEntry): PortionCard {
  const next = card.next ?? card.nextIfRelet ?? null;
  const reference = rentReference(entry, next);
  const tenant = card.entry?.tenant ?? card.next?.tenant;
  return {
    ...card,
    status: "paid",
    entry,
    next,
    vacancy: null,
    // Details are shown only for the tenant they belong to.
    tenancy: tenant !== undefined && sameTenantName(tenant, entry.tenant) ? card.tenancy : null,
    rentReference: reference,
    rentDifference: reference === null ? null : entry.amount - reference,
    undoBlockedReason: card.entry ? card.undoBlockedReason : card.laterEntry ? LATER_ENTRY_REASON : null,
    // Only a pending card says why its month cannot be logged.
    logBlockedReason: undefined,
  };
}

/** The card with its payment undone: vacant when that is what is left, else what was due before the payment, or a portion never let. */
function undone(card: PortionCard): PortionCard {
  const vacancy = card.vacancyIfUndone ?? null;
  const next = vacancy ? null : card.next;
  return {
    ...card,
    status: vacancy ? "vacant" : next ? "pending" : "needs-tenant",
    entry: null,
    next,
    vacancy,
    // As above: the details of a New tenant do not stay on the card of the tenant before.
    tenancy: next && card.entry && sameTenantName(next.tenant, card.entry.tenant) ? card.tenancy : null,
    rentReference: next?.suggestedAmount ?? null,
    rentDifference: null,
    // A payment is undone only when no later month has one, so nothing keeps the month from being logged again.
    undoBlockedReason: null,
    logBlockedReason: undefined,
  };
}

/**
 * The card as it will be once the change is saved, by the rules the server draws the month with (see month-view.ts), so the
 * figures do not move again when the real data arrives. The card it is given is not changed.
 */
export function applyChange(card: PortionCard, change: Change): PortionCard {
  switch (change.kind) {
    case "log":
      return card.next ? paidWith(card, { tenant: card.next.tenant, count: card.next.count, amount: change.amount }) : card;
    case "edit": {
      const entry = change.entry ?? card.entry;
      return entry ? paidWith(card, { ...entry, amount: change.amount }) : card;
    }
    case "undo":
      return card.entry ? undone(card) : card;
    case "new-tenant":
      // The details typed for the new tenant are not on the card until the page has loaded again.
      return { ...paidWith(card, { tenant: change.tenant, count: 1, amount: change.amount }), tenancy: null };
  }
}

/**
 * One change on its way. Once it is answered (`saving` false) it waits to be replaced by the server's own data: `settledSeq` is the
 * logical time the write was confirmed (see refresh-clock.ts) and `settledAt` the clock time, for the hard cap.
 */
export type WriteEntry = {
  change: Change;
  saving: boolean;
  settledSeq: number;
  settledAt: number;
  /** No answer said whether it saved: the card says so until the data that is asked for next shows which. */
  unsure?: boolean;
};
export type Overlay = Record<string, WriteEntry>;

/** How long an answered change may lie on data that arrived after the answer and may not contain it, at most, before it is let go. */
export const SETTLED_CAP_MS = 6000;

const keyOf = (monthKey: string, portionId: string) => `${monthKey}|${portionId}`;

/** Starts a change as saving. A portion has one change at a time in a month: a later one replaces an earlier. */
export function beginWrite(overlay: Overlay, monthKey: string, change: Change): Overlay {
  return { ...overlay, [keyOf(monthKey, change.portionId)]: { change, saving: true, settledSeq: 0, settledAt: 0 } };
}

/**
 * The request was answered and saved: the "Saving" mark goes, and the change waits for data that was asked for after this. With
 * `unsure` nothing said whether it saved: the change waits in the same way, marked, because it may have.
 */
export function settleWrite(overlay: Overlay, monthKey: string, portionId: string, seq: number, now: number, unsure = false): Overlay {
  const key = keyOf(monthKey, portionId);
  const entry = overlay[key];
  return entry ? { ...overlay, [key]: { ...entry, saving: false, settledSeq: seq, settledAt: now, ...(unsure ? { unsure } : {}) } } : overlay;
}

/** The request failed: the card goes back to what the server had. */
export function rollbackWrite(overlay: Overlay, monthKey: string, portionId: string): Overlay {
  const key = keyOf(monthKey, portionId);
  if (!(key in overlay)) return overlay;
  const rest = { ...overlay };
  delete rest[key];
  return rest;
}

/**
 * What is still on its way. A change that is saving stays. A change that was answered stays until data arrives that was asked for
 * after the answer (`arrivedSeq` is the logical time of the newest such data: a load asked for earlier cannot contain the write,
 * so it must not undo it). `landedAt` is when any data last arrived: once some has since the answer, a change that is still here
 * after SETTLED_CAP_MS is let go, in case the numbers were mixed up. While none has (no connection), the data under the change is
 * older than the change for certain, so it stays.
 */
export function liveOverlay(overlay: Overlay, arrivedSeq: number, now: number, landedAt = now): Overlay {
  const kept = Object.entries(overlay).filter(
    ([, entry]) =>
      entry.saving || (arrivedSeq <= entry.settledSeq && (landedAt <= entry.settledAt || now - entry.settledAt < SETTLED_CAP_MS)),
  );
  return kept.length === Object.keys(overlay).length ? overlay : Object.fromEntries(kept);
}

const idsWhere = (overlay: Overlay, monthKey: string, test: (entry: WriteEntry) => boolean) =>
  new Set(
    Object.entries(overlay)
      .filter(([key, entry]) => key.startsWith(`${monthKey}|`) && test(entry))
      .map(([, entry]) => entry.change.portionId),
  );

/** The ids of a month's portions whose change is not answered yet. */
export const savingIds = (overlay: Overlay, monthKey: string): Set<string> => idsWhere(overlay, monthKey, (entry) => entry.saving);

/** The ids of a month's portions whose change may or may not have saved. */
export const unsureIds = (overlay: Overlay, monthKey: string): Set<string> => idsWhere(overlay, monthKey, (entry) => entry.unsure === true);

/**
 * The month as it will be once its changes are saved: the cards changed, and the figures worked out from them as the server
 * does. A switched-off portion with neither a payment nor rent due has no card, so an undo can take its card away. The very same
 * view when the month has nothing on its way.
 */
export function applyOverlay(view: MonthView, overlay: Overlay, monthKey: string): MonthView {
  const mine = Object.entries(overlay).filter(([key]) => key.startsWith(`${monthKey}|`));
  if (mine.length === 0) return view;
  const cards = view.cards
    .map((card) => {
      const entry = mine.find(([, e]) => e.change.portionId === card.portionId)?.[1];
      return entry ? applyChange(card, entry.change) : card;
    })
    .filter((card) => !card.inactive || card.status === "paid" || card.status === "pending");
  return { ...view, cards, ...monthTotals(cards) };
}

/** What the month screen gives a sheet to change a card with while its request is on the way. */
export type Writes = {
  begin(monthKey: string, change: Change): void;
  settle(monthKey: string, portionId: string): void;
  /** Nothing said whether the change saved: it stays on the card, marked, until the page has loaded again. */
  unsure(monthKey: string, portionId: string): void;
  rollback(monthKey: string, portionId: string): void;
  /** Whether a change to the portion is still on its way, or may have saved: a second one is not started. */
  busy(monthKey: string, portionId: string): boolean;
  /** The sheet is about to load the page again: the clock takes the time of the load, so a late load cannot undo a newer write. */
  noteRefresh(): void;
};
