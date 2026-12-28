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
import { isValidIsoDay } from "@/lib/domain/year-month";
import { conflict } from "@/lib/errors";
import { RELOAD_HINT, reloadThen } from "@/lib/recovery-hint";
import type { SheetsGateway } from "./gateway";
import type { TenancyLogItem } from "./tenancy-log-store";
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
 * The day a tenancy ends when a new tenant starts on `newMoveIn`: that day, but never before
 * the old tenancy's own move-in date. An old move-in that is not a real day (typed by hand) is ignored.
 */
export function closingDay(previousMoveIn: string, newMoveIn: string): string {
  return isValidIsoDay(previousMoveIn) && previousMoveIn > newMoveIn ? previousMoveIn : newMoveIn;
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

/**
 * The Payments Log row of a payment that may have been a New tenant: the moment and person of the request that wrote it
 * (`savedAt`, `loggedBy`) and the date the rent was received, which a New tenant with no details closes the old tenancy on.
 */
export type ClosingRequest = { savedAt: string; loggedBy: string; dateReceived: string };

/** The same row, with the tenant it was for: the name of the tenancy a New tenant with details added. */
export type NewTenantRequest = ClosingRequest & { tenant: string };

/**
 * The portion's closed tenancies that a New tenant request closed: the ones stamped with the moment and person of that
 * request's Payments Log row (`closeTenancyRow` writes the request's own time and person in Updated at and Updated by,
 * and so does the log row) AND closed on the day that request closes on (`closingDay`: `closesOn`, or the tenancy's own later
 * move-in day). `closesOn` is the date received, or the new tenancy's move-in date when the request added one. A move-out the
 * owner recorded, an edit, or a row typed by hand never carries all three, so those are never taken for one, even when a Move
 * out and a New tenant share a stamp.
 */
export function closedByRequest(
  tenancies: Tenancy[],
  portionId: string,
  request: ClosingRequest,
  closesOn: string = request.dateReceived,
): Tenancy[] {
  if (closesOn === "") return [];
  return stampedClosings(tenancies, portionId, request).filter((t) => t.moveOut === closingDay(t.moveIn, closesOn));
}

/** The portion's closed tenancies last written at the moment and by the person of the request, whatever closed them. */
function stampedClosings(tenancies: Tenancy[], portionId: string, request: ClosingRequest): Tenancy[] {
  return tenancies.filter(
    (t) =>
      t.portionId === portionId &&
      t.moveOut !== "" &&
      request.savedAt !== "" &&
      t.updatedAt === request.savedAt &&
      t.updatedBy === request.loggedBy,
  );
}

/** One row of the Tenants tab an undo changes: the tenancy as it was, and the Move-out date it gets ("" opens it again). */
export type TenancyTakenBack = { tenancy: Tenancy; moveOut: string };

/**
 * What undoing a New tenant changes in the Tenants tab, from the requests that made the entry. `withdraw`: the tenancies those
 * requests added, that no longer stand for anybody. `reopen`: the tenancies they closed that were there before. A request that
 * replaced an earlier New tenant of the same month closed that one's tenancy; it is withdrawn too, not opened, as the undo
 * clears the whole entry.
 *
 * What a request added is known by the tenant's name and the request's stamp in the row, or, when the row was saved again since,
 * in its Added row of the Tenancy Log (`log`). What it closed is known by `closedByRequest`, or by its Closed row of the log.
 * `needsLog` says that a row could be told only by the log, and none was given.
 *
 * `gone` are the names of the requests that the Schedule holds no other payment of in the portion (see namesThatNeverCame): such a
 * tenant never came, so the rows of their name that this undo can tell are theirs are withdrawn as well (see the loop below).
 */
function takeBack(
  tenancies: Tenancy[],
  portionId: string,
  requests: NewTenantRequest[],
  log: TenancyLogItem[] | null,
  gone: readonly string[],
): { withdraw: Tenancy[]; reopen: Tenancy[]; needsLog: boolean } {
  let needsLog = false;
  const logged = (action: "Added" | "Closed", t: Tenancy, request: NewTenantRequest) => {
    if (log === null) needsLog = true;
    return (log ?? []).some(
      (item) =>
        item.action === action &&
        t.id !== "" &&
        item.tenancyId === t.id &&
        item.savedAt === request.savedAt &&
        item.changedBy === request.loggedBy &&
        (action === "Added" || item.newValue === t.moveOut),
    );
  };

  /** An open row that still carries the request's own stamp: nobody has saved it since. */
  const stamped = (t: Tenancy, request: NewTenantRequest) =>
    t.moveOut === "" && sameTenantName(t.tenant, request.tenant) && t.updatedAt === request.savedAt && t.updatedBy === request.loggedBy;

  const added = new Set<Tenancy>();
  const closed = new Set<Tenancy>();
  for (const request of requests) {
    if (request.savedAt === "") continue;
    const own = tenancies.filter(
      (t) =>
        t.portionId === portionId &&
        sameTenantName(t.tenant, request.tenant) &&
        isValidIsoDay(t.moveIn) &&
        !isWithdrawn(t) &&
        (stamped(t, request) || (!requests.some((other) => stamped(t, other)) && logged("Added", t, request))),
    );
    for (const t of own) added.add(t);
    const days = [request.dateReceived, ...own.map((t) => t.moveIn)];
    const byDay = new Set(days.flatMap((day) => closedByRequest(tenancies, portionId, request, day)));
    for (const t of stampedClosings(tenancies, portionId, request)) {
      if (byDay.has(t) || logged("Closed", t, request)) closed.add(t);
    }
  }
  // `gone` are the names the Schedule holds no other payment of: they never came, so every row of such a name is withdrawn too,
  // whoever added it and whenever, when it is open or was closed by one of these requests (a typo a Replace closed). A row
  // is left alone when it was on file before the payment (its stamp is older than the first request, or it has none: typed by
  // hand), or has no real move-in day.
  const firstRequest = Math.min(...requests.filter((r) => r.savedAt !== "").map((r) => Date.parse(r.savedAt)));
  const afterPayment = (t: Tenancy) => {
    const saved = Date.parse(t.updatedAt);
    return !Number.isNaN(saved) && !Number.isNaN(firstRequest) && saved >= firstRequest;
  };
  for (const name of gone) {
    for (const t of tenancies) {
      if (t.portionId !== portionId || !sameTenantName(t.tenant, name) || !isValidIsoDay(t.moveIn) || isWithdrawn(t)) continue;
      if (closed.has(t) || (t.moveOut === "" && (added.has(t) || afterPayment(t)))) added.add(t);
    }
  }
  // A tenancy the owner has moved out since is not a New tenant's any more: its move-out is a fact.
  const withdraw = [...added].filter((t) => t.moveOut === "" || closed.has(t));
  // Beside another open tenancy (details added later, a row typed by hand) nothing is opened.
  const stillOpen = tenancies.some((t) => t.portionId === portionId && t.moveOut === "" && !added.has(t));
  return { withdraw, reopen: stillOpen ? [] : [...closed].filter((t) => !added.has(t)), needsLog };
}

/**
 * Undoing a New tenant's first payment takes back what it did to the Tenants tab. The tenancy it added (when details were given)
 * is closed on the day before its move-in, which says it never began (`isWithdrawn`): left open, it would read as a tenant who
 * lives there, and the months nobody lived there would be due. The tenancies it closed are opened again: left closed, they
 * would read as a move-out, and the tenant still named in the Schedule would show as vacant.
 *
 * `requests` are the Payments Log rows that may have made the entry (a New tenant, a Replace of an entry, an edit of the amount
 * since). Nothing a Move out closed is touched, and no other open tenancy. `tenancies` is a fresh read. `readLog` reads the
 * Tenancy Log and is called only when a row cannot be told without it; it answers an empty list when it cannot. All the rows are
 * written with one call and read back. The answer has the rows whose read back showed the change (`done`, withdrawn ones first,
 * for the caller to record) and how many did not.
 */
export async function takeBackNewTenant(
  gateway: SheetsGateway,
  tenancies: Tenancy[],
  input: { portionId: string; requests: NewTenantRequest[]; readLog: () => Promise<TenancyLogItem[]>; gone?: readonly string[] },
  stamp: WriteStamp,
): Promise<{ done: TenancyTakenBack[]; notConfirmed: number }> {
  const gone = input.gone ?? [];
  let plan = takeBack(tenancies, input.portionId, input.requests, null, gone);
  if (plan.needsLog) plan = takeBack(tenancies, input.portionId, input.requests, await input.readLog(), gone);
  const changes: TenancyTakenBack[] = [
    ...plan.withdraw.map((tenancy) => ({ tenancy, moveOut: withdrawnMoveOut(tenancy.moveIn) })),
    ...plan.reopen.map((tenancy) => ({ tenancy, moveOut: "" })),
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
