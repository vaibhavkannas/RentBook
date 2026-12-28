import { requireOwner } from "@/lib/server/auth-guard";
import { getSheetsContext } from "@/lib/server/context";
import { handle, parseBody, readJsonBody } from "@/lib/server/http";
import { withHistoryToken } from "@/lib/server/retry-token";
import { cancelMoveOutBody } from "@/lib/server/schemas";
import { runWrite } from "@/lib/server/writes";
import { cancelMoveOut } from "@/lib/sheets/tenancy-service";

// A Google call gives up after 10 seconds; the whole request is cut off after 15.
export const maxDuration = 15;

/** Takes back a Move-out date that has not come yet: the tenant stays. Owner only. */
export async function POST(request: Request) {
  return handle(async () => {
    // Before the sign-in check: from the app's own page, as JSON, and no more than 32 KB.
    const raw = await readJsonBody(request);
    const viewer = await requireOwner();
    const body = parseBody(raw, cancelMoveOutBody);
    const result = await runWrite(viewer.email, () =>
      cancelMoveOut(getSheetsContext(), body, { now: new Date(), updatedBy: viewer.email }),
    );
    // The Tenancy Log rows stay here: the browser gets a signed retry token when the history did not save.
    return withHistoryToken(result, viewer.email);
  }, request);
}
