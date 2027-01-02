import { useEffect, useEffectEvent } from "react";
import { useRevalidator } from "react-router";
import { useIsOnline } from "~/components/online-status/online-status";
import { dismissNotification, OFFLINE_NOTIFICATION, toast } from "~/lib/toast";
import { hasListEdits } from "~/routes/list/queued-edits.client";
import { onListsSynced, syncLists } from "~/routes/list/sync.client";

async function announceAndSync() {
  if (!navigator.onLine || !(await hasListEdits())) return;
  toast.success("Back online - syncing changes");
  syncLists();
}

/**
 * Sends list edits made offline as soon as there's a connection, whichever
 * page is open, then refreshes that page.
 */
export function ListSync() {
  const { revalidate } = useRevalidator();
  const refresh = useEffectEvent(() => void revalidate());

  useIsOnline({
    onOnline: () => {
      dismissNotification(OFFLINE_NOTIFICATION);
      void announceAndSync();
    },
  });

  useEffect(function syncOnOpenAndResume() {
    const controller = new AbortController();
    const stopListening = onListsSynced(() => refresh());
    // Left queued by an earlier visit: no reconnection is coming to send them.
    void announceAndSync();
    // A suspended page can miss the reconnection, and its retries.
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.visibilityState === "visible") syncLists();
      },
      { signal: controller.signal },
    );
    return () => {
      controller.abort();
      stopListening();
    };
  }, []);

  return null;
}
