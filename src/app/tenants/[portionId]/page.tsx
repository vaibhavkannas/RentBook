import { isWithdrawn } from "@/lib/domain/tenancy";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";
import LoadProblem from "@/components/LoadProblem";
import CancelMoveOut from "@/components/CancelMoveOut";
import MoveOutForm from "@/components/MoveOutForm";
import TenancyForm from "@/components/TenancyForm";
import { Card } from "@/components/ui/Card";
import { Icon, type IconName } from "@/components/ui/Icon";
import { Notice } from "@/components/ui/Notice";
import { Page } from "@/components/ui/Page";
import { SectionLabel } from "@/components/ui/SectionLabel";
import { PageHeader } from "@/components/ui/PageHeader";
import { monthParam, withMonth } from "@/lib/app-nav";
import { todayIso } from "@/lib/domain/year-month";
import { AppError } from "@/lib/errors";
import { formatDay, formatRupees } from "@/lib/format";
import { getViewer } from "@/lib/server/auth-guard";
import { getSheetsContext } from "@/lib/server/context";
import { readWrittenAt } from "@/lib/server/freshness";
import { problemMessage, setupHrefFor } from "@/lib/server/problem";
import { readTenancyHistory } from "@/lib/sheets/tenancy-log-read";
import { getPortionTenants, type PortionTenants } from "@/lib/sheets/tenancy-service";
import { emptyMoveOutForm, emptyTenancyForm, tenancyFormText } from "@/lib/tenancy-input";
import {
  HISTORY_EMPTY_HINT,
  HISTORY_EMPTY_TITLE,
  historyEntries,
  historyOverLimitNote,
  historyProblemNotice,
  type HistoryEntry,
} from "@/lib/tenancy-history";
import { showChangedNotice, tenantsPagePath, TENANCY_CONFLICT_MESSAGE } from "@/lib/tenancy-response";
import {
  addDetailsHint,
  changeMoveOutHint,
  movesOutText,
  advanceOutcome,
  advanceSummary,
  lastUpdatedText,
  moveOutHint,
  noCurrentTenancyNote,
  phoneHref,
  recordMoveOutHint,
  tenancyPeriod,
  vacantSinceNote,
} from "@/lib/tenancy-view";

// A Google call gives up after 10 seconds; the whole request is cut off after 15.
export const maxDuration = 15;

/** The round icon of each kind of History entry, with its tint: the icon says the kind, the title says it in words. */
const HISTORY_LOOK: Record<HistoryEntry["kind"], { icon: IconName; tint: string }> = {
  added: { icon: "user", tint: "bg-accent-soft text-accent" },
  edited: { icon: "list", tint: "bg-accent-soft text-accent" },
  "moved-out": { icon: "out", tint: "bg-warn-bg text-warn-ink" },
  other: { icon: "dots", tint: "bg-surface-2 text-muted" },
};

/** One label and value of the current tenancy. An empty value reads "Not added". */
function Detail({ label, children }: { label: string; children?: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 py-2 text-sm">
      <dt className="shrink-0 text-muted">{label}</dt>
      <dd className="min-w-0 break-words text-right">
        {children || <span className="text-muted">Not added</span>}
      </dd>
    </div>
  );
}

/** Long text (notes) on a full-width row of its own, left-aligned, with its line breaks kept. */
function LongDetail({ label, children }: { label: string; children?: ReactNode }) {
  return (
    <div className="py-2 text-sm">
      <dt className="text-muted">{label}</dt>
      <dd className="mt-0.5 whitespace-pre-wrap break-words text-left">
        {children || <span className="text-muted">Not added</span>}
      </dd>
    </div>
  );
}

/** The title of the page, with its way back to the month screen. */
function Header({ title }: { title: string }) {
  return <PageHeader title={title} back={{ href: "/", label: "Back to month" }} />;
}

export default async function TenantsPage({
  params,
  searchParams,
}: {
  params: Promise<{ portionId: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const viewer = await getViewer();
  if (!viewer) redirect("/signin");

  const { portionId } = await params;
  // A form that met a conflict opens this page again with ?changed=1, so the notice is the page's own and stays
  // until the next normal visit or save. A normal visit never has it.
  const search = await searchParams;
  const changed = showChangedNotice(search);
  // The month the person opened this page from: the forms keep it in the address, and the arrow back leads to it.
  const monthKey = monthParam(search?.month);

  let data: PortionTenants | null = null;
  let problem: string | null = null;
  let setupHref: string | undefined;
  let unknownPortion = false;
  // Data no older than this person's own last save, for the tenants and for the History.
  const minFetchedAt = await readWrittenAt(viewer.email);
  try {
    data = await getPortionTenants(getSheetsContext(), portionId, { minFetchedAt });
  } catch (error) {
    if (error instanceof AppError) {
      // getPortionTenants answers an id that is not one of the portions with a validation error; nothing else on this page does.
      if (error.code === "validation") unknownPortion = true;
      else {
        problem = problemMessage(error, viewer);
        setupHref = setupHrefFor(error, viewer, monthKey);
      }
    } else {
      problem = problemMessage(error, viewer);
    }
  }
  // notFound() throws, so it must stay outside the try block above.
  if (unknownPortion) notFound();

  if (!data) {
    return (
      <Page>
        <Header title="Tenant details" />
        <LoadProblem
          message={problem ?? "Couldn't reach Google Sheets. Try again."}
          retryHref={tenantsPagePath(portionId, monthKey)}
          setupHref={setupHref}
        />
      </Page>
    );
  }

  const { portion, scheduleTenant, current, mismatched, past, vacantSince, tenantsProblem } = data;

  // The Tenants tab cannot be used (a header was changed): say what is wrong. Rent logging does not need it.
  if (tenantsProblem !== undefined) {
    return (
      <Page>
        <Header title={portion.name} />
        <LoadProblem
          title="Can't show the tenant details"
          message={`${tenantsProblem} Put the header back, then try again. Logging rent and the other pages still work.`}
          retryHref={tenantsPagePath(portion.id, monthKey)}
          setupHref={viewer.isOwner ? withMonth("/setup", monthKey) : undefined}
        />
      </Page>
    );
  }
  // The History reads the Tenancy Log on its own (one read, kept 15 seconds). It never fails the page: a problem is shown in its place.
  const history = await readTenancyHistory(getSheetsContext(), portion.id, { minFetchedAt });
  const names = new Map<string, string>();
  for (const tenancy of [...past, mismatched, current]) if (tenancy) names.set(tenancy.id, tenancy.tenant);
  const { entries: historyItems, older: olderChanges } = historyEntries(history.items, names, viewer.email);
  const today = todayIso(new Date());
  const phoneLink = current ? phoneHref(current.phone) : null;
  const advance = current ? advanceSummary(current) : null;
  const note = current
    ? null
    : noCurrentTenancyNote({
        scheduleTenant,
        mismatched,
        // a New tenant that was undone never moved in, so never moved out
        lastPast: past.find((tenancy) => !isWithdrawn(tenancy)),
        // a move-out dated after today has not left the portion vacant yet
        vacant: Boolean(vacantSince) && vacantSince! <= today,
        today,
      });
  // A tenant the Schedule names, with no open tenancy (so no details to move out) and no move-out yet, can still be recorded
  // as moved out: the details are not needed first.
  const canRecordMoveOut = !current && !mismatched && scheduleTenant !== null && !vacantSince;

  return (
    <Page>
      <Header title={portion.name} />
      {changed && (
        <Notice tone="warn" role="alert" className="mt-3 mb-2">
          {TENANCY_CONFLICT_MESSAGE}
        </Notice>
      )}
      <p className="mt-1 break-words text-sm text-muted">
        {scheduleTenant === null ? "No tenant recorded yet." : `Tenant in the Schedule: ${scheduleTenant}`}
      </p>

      {portion.inactive && (
        <Notice tone="warn" className="mt-3">
          This portion is switched off. Its history stays here.
        </Notice>
      )}

      {vacantSince && !current?.moveOut && <p className="mt-2 text-sm font-medium">{vacantSinceNote(vacantSince, today, portion.inactive)}</p>}

      <Card as="section" aria-labelledby="current-heading" className="mt-4">
        <SectionLabel id="current-heading" className="mb-1">Current tenancy</SectionLabel>

        {current ? (
          <>
            <p className="mt-1 break-words font-medium">{current.tenant}</p>
            {current.moveOut !== "" && <p className="mt-1 break-words text-sm font-medium text-warn-ink">{movesOutText(current.moveOut)}</p>}
            <dl className="mt-2 divide-y divide-line">
              <Detail label="Phone">
                {phoneLink ? (
                  <a href={phoneLink} className="press inline-flex min-h-11 items-center underline">
                    {current.phone}
                  </a>
                ) : (
                  current.phone
                )}
              </Detail>
              <Detail label="Moved in">{current.moveIn && formatDay(current.moveIn)}</Detail>
              <Detail label="Agreement ends">{current.agreementEnd.trim() && formatDay(current.agreementEnd.trim())}</Detail>
              <Detail label="Advance">{advance}</Detail>
              {current.refund !== null && <Detail label="Refund">{formatRupees(current.refund)}</Detail>}
              {current.deductions !== null && <Detail label="Deductions">{formatRupees(current.deductions)}</Detail>}
              <LongDetail label="Notes">{current.notes}</LongDetail>
              <Detail label="Last updated">{lastUpdatedText(current)}</Detail>
            </dl>
            <TenancyForm
              key={`edit-${current.id}`}
              target={{
                mode: "edit",
                portionId: portion.id,
                tenant: current.tenant,
                id: current.id,
                expectedUpdatedAt: current.updatedAt,
              }}
              initial={tenancyFormText(current)}
              noticeShown={changed}
              monthKey={monthKey}
            />
          </>
        ) : scheduleTenant === null ? (
          <p className="mt-2 text-sm text-muted">
            Add a tenant from the month screen first. Then you can add their details here.
          </p>
        ) : portion.inactive ? (
          // Details open a tenancy, which a switched-off portion does not take: the service refuses it, so the form is not offered.
          <p className="mt-2 text-sm text-muted">Switch the portion on in Portion settings to add details.</p>
        ) : (
          <>
            <h3 className="mt-2 text-sm font-medium">Add details</h3>
            <p className="mt-1 break-words text-sm text-muted">{addDetailsHint(scheduleTenant)}</p>
            {note && <p className="mt-1 break-words text-sm text-muted">{note}</p>}
            <TenancyForm
              key={`create-${scheduleTenant}`}
              target={{ mode: "create", portionId: portion.id, tenant: scheduleTenant }}
              initial={emptyTenancyForm(today)}
              noticeShown={changed}
              monthKey={monthKey}
            />
          </>
        )}
      </Card>

      {current && (
        <Card as="section" aria-labelledby="move-out-heading" className="mt-4">
          <SectionLabel id="move-out-heading" className="mb-1">Move out</SectionLabel>
          <p className="mt-1 break-words text-sm text-muted">{current.moveOut !== "" ? changeMoveOutHint(current.tenant, portion.name, current.moveOut) : moveOutHint(current.tenant, portion.name)}</p>
          <MoveOutForm
            key={`move-out-${current.id}`}
            tenant={current.tenant}
            portionName={portion.name}
            portionId={portion.id}
            noticeShown={changed}
            monthKey={monthKey}
            target={{
              id: current.id,
              expectedUpdatedAt: current.updatedAt,
              hasAdvance: current.advance !== null,
              initialNotes: current.notes,
            }}
            recorded={{ refund: current.refund, deductions: current.deductions }}
            aside={
              viewer.isOwner && current.moveOut !== "" ? (
                <CancelMoveOut
                  key={`cancel-move-out-${current.id}`}
                  target={{ id: current.id, expectedUpdatedAt: current.updatedAt }}
                  tenant={current.tenant}
                  moveOut={current.moveOut}
                  recorded={{ advanceStatus: current.advanceStatus, refund: current.refund, deductions: current.deductions }}
                  portionId={portion.id}
                  noticeShown={changed}
                  monthKey={monthKey}
                />
              ) : undefined
            }
            initial={{ ...emptyMoveOutForm(today, current), ...(current.moveOut !== "" && { moveOut: current.moveOut }) }}
          />
        </Card>
      )}

      {canRecordMoveOut && (
        <Card as="section" aria-labelledby="move-out-heading" className="mt-4">
          <SectionLabel id="move-out-heading" className="mb-1">Move out</SectionLabel>
          <p className="mt-1 break-words text-sm text-muted">{recordMoveOutHint(scheduleTenant)}</p>
          <MoveOutForm
            key={`record-move-out-${scheduleTenant}`}
            tenant={scheduleTenant}
            portionName={portion.name}
            portionId={portion.id}
            noticeShown={changed}
            monthKey={monthKey}
            target={{ kind: "record", portionId: portion.id, tenant: scheduleTenant }}
            initial={emptyMoveOutForm(today, { advanceStatus: null, notes: "" })}
          />
        </Card>
      )}

      <section aria-labelledby="past-heading" className="mt-6">
        <SectionLabel id="past-heading" className="mb-2 mt-1 px-0.5">Past tenants</SectionLabel>
        {past.length === 0 ? (
          <p className="mt-2 text-sm text-muted">No past tenants yet.</p>
        ) : (
          <ul className="mt-2 space-y-3">
            {past.map((tenancy) => {
              const outcome = advanceOutcome(tenancy);
              return (
                <Card as="li" key={tenancy.rowNumber}>
                  <p className="break-words font-medium">{tenancy.tenant}</p>
                  <p className="mt-1 text-sm text-muted">{tenancyPeriod(tenancy.moveIn, tenancy.moveOut)}</p>
                  {outcome && <p className="mt-1 text-sm">{outcome}</p>}
                </Card>
              );
            })}
          </ul>
        )}
      </section>

      <section aria-labelledby="history-heading" className="mt-6">
        <SectionLabel id="history-heading" className="mb-2 mt-1 px-0.5">History</SectionLabel>
        {history.problem !== undefined ? (
          <Notice tone="warn" className="mt-2">
            {historyProblemNotice(history.problem)}
          </Notice>
        ) : historyItems.length === 0 ? (
          <>
            <p className="mt-2 text-sm">{HISTORY_EMPTY_TITLE}</p>
            <p className="mt-1 text-sm text-muted">{HISTORY_EMPTY_HINT}</p>
          </>
        ) : (
          <>
            <Card className="mt-2">
              <ol className="divide-y divide-line">
                {historyItems.map((entry, index) => (
                  <li key={index} className="grid min-w-0 grid-cols-[2.125rem_minmax(0,1fr)] gap-3 break-words py-3 first:pt-0 last:pb-0">
                    <span aria-hidden="true" className={`grid size-[2.125rem] place-items-center rounded-full ${HISTORY_LOOK[entry.kind].tint}`}>
                      <Icon name={HISTORY_LOOK[entry.kind].icon} className="size-4.5 shrink-0" />
                    </span>
                    <div className="min-w-0">
                      <p className="text-sm font-medium">{entry.title}</p>
                      {entry.lines.length > 0 && (
                        <ul className="mt-1 space-y-0.5">
                          {entry.lines.map((line, lineIndex) => (
                            <li key={lineIndex} className="text-sm">
                              {line}
                            </li>
                          ))}
                        </ul>
                      )}
                      <p className="mt-1 text-sm text-muted">{entry.meta}</p>
                    </div>
                  </li>
                ))}
              </ol>
            </Card>
            {olderChanges > 0 && <p className="mt-2 text-sm text-muted">{historyOverLimitNote()}</p>}
          </>
        )}
      </section>
    </Page>
  );
}
