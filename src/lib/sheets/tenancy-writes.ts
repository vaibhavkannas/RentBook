import {
  currentTenancy,
  isWithdrawn,
  newTenancyId,
  sameTenantName,
  validateTenancyFields,
  validateTenantName,
  withdrawnMoveOut,
  type Tenancy,
  type TenancyFields,
} from "@/lib/domain/tenancy";
import { closingDay, type UndoDecision } from "@/lib/domain/new-tenant-undo";
import { isValidIsoDay } from "@/lib/domain/year-month";
import { conflict } from "@/lib/errors";
import { RELOAD_HINT, reloadThen } from "@/lib/recovery-hint";
import type { SheetsGateway } from "./gateway";
import { appendTenancy, closeTenancyRow, readTenancies, writeMoveOutDates } from "./tenants-store";

/**
 * The tenancy write steps that `saveTenancy` (tenancy-service.ts) and `logPayment` (service.ts) share.
 * They live in their own module, which imports neither of those two, so that service.ts can use
 * them without a circular import. Callers pass the tenancies they loaded; recordNewTenant reads the Tenants tab
 * once more after its append, to find the rows to close where they are now.
 */

/** Who changed a row and when: written to the row's Updated by and Updated at cells. */
export type WriteStamp = { now: Date; updatedBy: string };

/** A new tenancy whose name and fields have already been checked. */
export type NewTenancy = {
  portionId: string;
  tenant: string;
  fields: ReturnType<typeof validateTenancyFields>;
};

/** Checks a new tenancy's name and fields without touching the sheet. Throws validation() when they are wrong. */
export function checkNewTenancy(portionId: string, tenant: string, fields: TenancyFields): NewTenancy {
  return {
    portionId,
    tenant: validateTenantName(tenant),
    fields: validateTenancyFields(fields),
  };
}

/**
 * Appends a new current tenancy and returns the row it wrote (without a row number). Refused with a conflict,
 * before anything is written, when the portion's current tenancy (in `tenancies`) already belongs to the same
 * tenant name. Where Google puts the row is not known here: a blank row inside the tab makes it land there and
 * moves the rows below it down. The caller finds the row again by its id (see recordNewTenant).
 */
async function appendNewTenancy(
  gateway: SheetsGateway,
  tenancies: Tenancy[],
  checked: NewTenancy,
  stamp: WriteStamp,
): Promise<Omit<Tenancy, "rowNumber">> {
  const { portionId, tenant, fields } = checked;
  const existing = currentTenancy(tenancies, portionId);
  if (existing && sameTenantName(existing.tenant, tenant)) {
    throw conflict(`Details already exist for ${tenant}. ${reloadThen("check the details")}`);
  }
  const row: Omit<Tenancy, "rowNumber"> = {
    id: newTenancyId(),
    portionId,
    tenant,
    phone: fields.phone,
    moveIn: fields.moveIn,
    agreementEnd: fields.agreementEnd,
    advance: fields.advance,
    advanceDate: fields.advanceDate,
    advanceStatus: fields.advance === null ? null : "Held",
    refund: null,
    deductions: null,
    notes: fields.notes,
    moveOut: "",
    updatedBy: stamp.updatedBy,
    updatedAt: stamp.now.toISOString(),
  };
  await appendTenancy(gateway, row);
  return row;
}

/**
 * Writes `moveOut` (and who and when) into the tenancy's own row, with one write that touches only the
 * Move-out date, Updated by and Updated at cells. The rest of the row is never rewritten.
 */
async function closeTenancy(
  gateway: SheetsGateway,
  tenancy: Tenancy,
  moveOut: string,
  stamp: WriteStamp,
): Promise<void> {
  await closeTenancyRow(gateway, tenancy.rowNumber, {
    moveOut,
    updatedBy: stamp.updatedBy,
    updatedAt: stamp.now.toISOString(),
  });
}

/** A tenancy a new tenant ended: as it was before (open) and the day it was closed on. */
export type ClosedTenancy = { tenancy: Tenancy; moveOut: string };

/**
 * The tenancy work of a new tenant: add the new tenancy when details were given (new row first), then close the
 * portion's previous open tenancies on the new move-in date, or on the date received when no details were given.
 * `tenancies` is what the caller read before it wrote anything. The previous open tenancies are taken from it,
 * but the rows to close are found again by their ID in a fresh read after the append, because the append can
 * move rows (a blank row inside the Tenants tab). A previous tenancy that is no longer there, or that someone
 * has closed in the meantime, is skipped. Each is closed no earlier than its own move-in date.
 *
 * An open tenancy of the same tenant name as the new tenant (`tenant`, compared as the vacancy rule compares names) is NOT
 * closed: it is the same person starting a count again, not a tenant who left, and a closed row of that name would read as
 * a move-out that nobody recorded and make the portion vacant. Only a different name means the old tenant left.
 *
 * Returns the new tenancy as it is stored now (`created`, null when no details were given) and each tenancy it closed
 * with the day (`closed`, as it was before: the Tenancy Log records them). Closes nothing and refuses with a conflict when
 * the row that was just appended cannot be found again.
 */
export async function recordNewTenant(
  gateway: SheetsGateway,
  tenancies: Tenancy[],
  input: { portionId: string; tenant: string; newTenancy: NewTenancy | undefined; dateReceived: string },
  stamp: WriteStamp,
): Promise<{ created: Tenancy | null; closed: ClosedTenancy[] }> {
  const previousIds = new Set(
    tenancies
      .filter((t) => t.portionId === input.portionId && t.moveOut === "" && !sameTenantName(t.tenant, input.tenant))
      .map((t) => t.id),
  );
  const added = input.newTenancy
    ? await appendNewTenancy(gateway, tenancies, input.newTenancy, stamp)
    : undefined;
  if (!added && previousIds.size === 0) return { created: null, closed: [] };

  const fresh = await readTenancies(gateway);
  const created = added ? fresh.findLast((t) => t.id === added.id) : undefined;
  if (added && !created) {
    throw conflict(`The Tenants tab in your Sheet changed while the details were being saved. ${RELOAD_HINT}`);
  }

  const newMoveIn = input.newTenancy?.fields.moveIn ?? input.dateReceived;
  const closed: ClosedTenancy[] = [];
  for (const open of fresh) {
    if (!previousIds.has(open.id) || open.portionId !== input.portionId || open.moveOut !== "") continue;
    if (open.id === added?.id) continue;
    const moveOut = closingDay(open.moveIn, newMoveIn);
    await closeTenancy(gateway, open, moveOut, stamp);
    closed.push({ tenancy: open, moveOut });
  }
  return { created: created ?? null, closed };
}

/** One row of the Tenants tab an undo changes: the tenancy as it was, and the Move-out date it gets ("" opens it again). */
export type TenancyTakenBack = { tenancy: Tenancy; moveOut: string };

/**
 * Undoing a New tenant's first payment takes back what it did to the Tenants tab. The tenancy it added (when details were given)
 * is closed on the day before its move-in, which says it never began (`isWithdrawn`): left open, it would read as a tenant who
 * lives there, and the months nobody lived there would be due. The tenancies it closed are opened again: left closed, they
 * would read as a move-out, and the tenant still named in the Schedule would show as vacant.
 *
 * What to change is decided by `decideUndo` (domain/new-tenant-undo.ts), which the month card and the optimistic screen use too. Nothing
 * a Move out closed is touched. `decision` was made from a fresh read of the Tenants tab. All the rows are
 * written with one call and read back. The answer has the rows whose read back showed the change (`done`, withdrawn ones first,
 * for the caller to record) and how many did not.
 */
export async function takeBackNewTenant(
  gateway: SheetsGateway,
  decision: UndoDecision,
  stamp: WriteStamp,
): Promise<{ done: TenancyTakenBack[]; notConfirmed: number }> {
  const changes: TenancyTakenBack[] = [
    ...decision.withdraw.map((tenancy) => ({ tenancy, moveOut: withdrawnMoveOut(tenancy.moveIn) })),
    ...decision.reopen.map((tenancy) => ({ tenancy, moveOut: "" })),
  ];
  if (changes.length === 0) return { done: [], notConfirmed: 0 };
  await writeMoveOutDates(
    gateway,
    changes.map(({ tenancy, moveOut }) => ({ rowNumber: tenancy.rowNumber, moveOut })),
    { updatedBy: stamp.updatedBy, updatedAt: stamp.now.toISOString() },
  );
  const fresh = await readTenancies(gateway);
  const done = changes.filter(({ tenancy, moveOut }) => {
    const now = fresh.find((candidate) => candidate.rowNumber === tenancy.rowNumber && candidate.id === tenancy.id);
    return now !== undefined && now.moveOut === moveOut;
  });
  return { done, notConfirmed: changes.length - done.length };
}

export { closedByRequest, closingDay, type ClosingRequest, type NewTenantRequest } from "@/lib/domain/new-tenant-undo";
