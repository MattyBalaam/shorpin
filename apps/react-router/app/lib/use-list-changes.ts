import { useEffect, useEffectEvent } from "react";
import type { ListChange } from "./list-channel.client";

/**
 * Keeps a page up to date with changes made to lists elsewhere. `onChanged` is
 * called for each one announced, and `onMissed` whenever there may have been
 * some that weren't heard: they're never sent again, so a page that was
 * suspended, or whose connection dropped, would silently stay out of date.
 */
export function useListChanges(
  listIds: string[],
  handlers: { onChanged: (change: ListChange) => void; onMissed: () => void },
) {
  const onChanged = useEffectEvent((change: ListChange) => handlers.onChanged(change));
  const onMissed = useEffectEvent(() => {
    if (navigator.onLine) handlers.onMissed();
  });

  // Sorted, so moving a list doesn't listen to them all again.
  const key = listIds.toSorted().join(",");

  useEffect(
    function watchLists() {
      if (!key) return;
      let cancelled = false;
      let stops: Array<() => void> = [];

      // Loaded once the page is up, as the client is a large part of its code.
      import("./list-channel.client")
        .then(({ watchList }) => {
          if (cancelled) return;
          stops = key.split(",").map((listId) =>
            watchList(listId, {
              onChanged: (change) => onChanged(change),
              onJoined: () => onMissed(),
            }),
          );
        })
        .catch((error) => {
          console.error("Failed to load Supabase realtime client:", error);
        });

      return () => {
        cancelled = true;
        for (const stop of stops) stop();
      };
    },
    [key],
  );

  useEffect(function refreshOnResume() {
    const controller = new AbortController();
    const { signal } = controller;

    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.visibilityState === "visible") onMissed();
      },
      { signal },
    );
    // Restored from the back/forward cache: no visibilitychange, no loader.
    window.addEventListener(
      "pageshow",
      (event) => {
        if (event.persisted) onMissed();
      },
      { signal },
    );

    return () => controller.abort();
  }, []);
}
