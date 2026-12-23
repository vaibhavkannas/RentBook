/**
 * Loading the page again without losing it. router.refresh() with no connection ends in a full browser navigation, which puts the
 * browser's own error page in the place of the app and of whatever it was saying. So while the browser says it is offline the load
 * is not started: it is owed, and done once when the connection is back. (A connection that fails while the browser still says it
 * is online is Next's to handle: `experimental.useOffline` in next.config.ts makes the router wait and try again.)
 */

/** Said when the person asks for a load and there is no connection. */
export const OFFLINE_REFRESH_MESSAGE = "You're offline. The figures will be loaded again when you're back online.";

export const isOffline = (): boolean => typeof navigator !== "undefined" && navigator.onLine === false;

/** For useSyncExternalStore: tells `onChange` when the browser goes offline or comes back. */
export function subscribeToConnection(onChange: () => void): () => void {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

let owed: (() => void) | null = null;

function payOwed() {
  window.removeEventListener("online", payOwed);
  const load = owed;
  owed = null;
  load?.();
}

/**
 * Runs `load` (which asks the router for the page again) now, and answers true; or, offline, keeps it for when the connection is
 * back, and answers false. One load is owed at most: the latest asked for shows everything the earlier ones would have.
 */
export function safeRefresh(load: () => void): boolean {
  if (!isOffline()) {
    owed = null;
    load();
    return true;
  }
  if (owed === null) window.addEventListener("online", payOwed);
  owed = load;
  return false;
}
