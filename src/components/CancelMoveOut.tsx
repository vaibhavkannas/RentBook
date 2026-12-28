"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { LiveNotice } from "@/components/ui/Notice";
import { Sheet } from "@/components/ui/Sheet";
import { SlowHint } from "@/components/ui/SlowHint";
import { useToast } from "@/components/ui/Toast";
import { HISTORY_NOT_SAVED, settleHistory } from "@/lib/history-retry";
import { sendJson } from "@/lib/post-json";
import { sendFailureMessage } from "@/lib/request-copy";
import { plainMessage } from "@/lib/form-errors";
import { cancelMoveOutToastText } from "@/lib/toast-copy";
import { applyPageMove, pageAfterConflict, pageAfterSave, saveFailure, TENANCY_NO_CONFIRMATION, type TenancyApiBody } from "@/lib/tenancy-response";
import { cancelMoveOutText } from "@/lib/tenancy-view";

type Props = {
  /** The tenancy as the page was rendered: its id and `updatedAt` are the stale-screen check. */
  target: { id: string; expectedUpdatedAt: string };
  tenant: string;
  /** The move-out date still to come, YYYY-MM-DD. */
  moveOut: string;
  portionId: string;
  noticeShown?: boolean;
  monthKey?: string | null;
};

/**
 * "Cancel move-out" for a tenant whose move-out date has not come yet (the owner's button, beside the date change): a plain
 * secondary button and a one-tap confirmation sheet. It only posts; the server decides whether the date can still be taken away.
 */
export default function CancelMoveOut({ target, tenant, moveOut, portionId, noticeShown = false, monthKey = null }: Props) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const keep = useRef<HTMLButtonElement>(null);

  async function cancel() {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    const sent = await sendJson<TenancyApiBody>("/api/tenancies/cancel-move-out", target);
    setBusy(false);
    if (sent.kind !== "answer") return setProblem(sendFailureMessage(sent, TENANCY_NO_CONFIRMATION));
    if (sent.body.ok) {
      setOpen(false);
      applyPageMove(router, pageAfterSave(portionId, noticeShown, monthKey));
      toast.show(cancelMoveOutToastText(tenant));
      void settleHistory(sent.body).then((ok) => ok || toast.show(HISTORY_NOT_SAVED));
      return;
    }
    const failure = saveFailure(sent.body, []);
    if (failure.refresh) {
      // The page behind the sheet is out of date (or the day has come): it loads again with the changed-just-now notice.
      setOpen(false);
      applyPageMove(router, pageAfterConflict(portionId, noticeShown, monthKey));
      return;
    }
    setProblem(plainMessage(failure.problem));
  }

  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)} aria-label={`Cancel move-out of ${tenant}`}>
        Cancel move-out
      </Button>
      {open && (
        <Sheet labelledBy="cancel-move-out-title" describedBy="cancel-move-out-text" onClose={() => setOpen(false)} canClose={!busy} closeOnBackdrop={false} initialFocus={keep}>
          <h2 id="cancel-move-out-title" className="break-words text-lg font-semibold">
            Cancel the move-out?
          </h2>
          <p id="cancel-move-out-text" className="mt-3 break-words text-sm">
            {cancelMoveOutText(tenant, moveOut)}
          </p>
          <LiveNotice tone="danger" className="mt-3">
            {problem}
          </LiveNotice>
          <div className="mt-4 space-y-3">
            <Button size="lg" className="w-full" onClick={() => void cancel()} pending={busy} pendingLabel="Saving…">
              Yes, {tenant} stays
            </Button>
            <Button ref={keep} variant="quiet" className="w-full" onClick={() => setOpen(false)} disabled={busy}>
              Keep the move-out
            </Button>
            <SlowHint busy={busy} />
          </div>
        </Sheet>
      )}
    </>
  );
}
