"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useSyncExternalStore, useTransition } from "react";
import { Icon } from "@/components/ui/Icon";
import { IconButton } from "@/components/ui/IconButton";
import { useToast } from "@/components/ui/Toast";
import { isOffline, OFFLINE_REFRESH_MESSAGE, safeRefresh } from "@/lib/safe-refresh";
import { refreshLook, type RefreshStore } from "@/lib/refresh-status";
import { cx } from "@/lib/ui-classes";

/**
 * The round refresh button of the month screen's header. A press loads the page again from the server (router.refresh in a
 * transition, so the figures on the screen stay until the new ones are there), turns the icon once, and then shows a green check
 * for a moment. It keeps its 44 px square whatever it shows, so nothing moves. Its state lives in the store, so a press draws
 * this button (and the "Updated" words) and not the screen. With no connection a press says so, and the page is loaded when it is back.
 */
export default function RefreshButton({ store, onStart }: { store: RefreshStore; onStart?: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const [pending, startTransition] = useTransition();
  const phase = useSyncExternalStore(store.subscribe, store.get, () => "idle" as const);
  const wasPending = useRef(false);
  const look = refreshLook(phase);

  // The page is back when the transition ends. (A transition that ends is told to the store, which waits out the turn.)
  useEffect(() => {
    if (wasPending.current && !pending) store.finish();
    wasPending.current = pending;
  }, [pending, store]);
  // Another month has no refresh button: a turn that is under way ends with it, or it would be "Updating" for ever.
  useEffect(() => () => store.finish(), [store]);

  const load = () => {
    onStart?.();
    startTransition(() => router.refresh());
  };

  return (
    <>
      <IconButton
        framed={look.frame}
        label="Refresh"
        aria-busy={phase === "updating"}
        onClick={() => {
          if (isOffline()) {
            safeRefresh(load);
            return toast.show(OFFLINE_REFRESH_MESSAGE);
          }
          if (store.start()) safeRefresh(load);
        }}
      >
        <span className={cx("grid place-items-center", look.turning && "refresh-turn")}>
          <Icon name={look.icon} />
        </span>
      </IconButton>
      <span role="status" className="sr-only">
        {look.announcement}
      </span>
    </>
  );
}
