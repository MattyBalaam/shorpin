import { href } from "react-router";
import { toItemRefs } from "~/lib/offline-merge";
import { putPreloadedListSnapshots } from "~/lib/offline-store.client";
import type { PreloadedList } from "../list/preload";

// What the last completed preload covered, so going back to home without
// anything having changed doesn't download every list again.
let preloadedKey: string | null = null;

/**
 * Downloads every list into the offline store, so lists never opened on this
 * device still open offline. Best effort: a failure leaves the snapshots as
 * they were, and the next visit to home tries again.
 */
export async function preloadLists({
  userId,
  updatedKey,
  signal,
}: {
  userId: string;
  updatedKey: number;
  signal: AbortSignal;
}) {
  const key = `${userId}:${updatedKey}`;
  if (key === preloadedKey) return;

  const startedAt = Date.now();

  try {
    const response = await fetch(href("/preload-lists"), {
      priority: "low",
      // A stale session redirects to /login: not ours to follow.
      redirect: "manual",
      signal,
    });
    if (!response.ok) return;

    const lists = (await response.json()) as PreloadedList[];
    signal.throwIfAborted();

    await putPreloadedListSnapshots(
      userId,
      startedAt,
      lists.map(({ slug, data }) => {
        const items = toItemRefs(data.defaultValue.items);
        return {
          slug,
          listId: data.listId,
          serverData: data,
          baseline: items,
          baselineFetchedAt: startedAt,
          desired: items,
          cachedAt: startedAt,
        };
      }),
    );
    preloadedKey = key;
  } catch (error) {
    if (!signal.aborted) console.warn("Couldn't preload lists", error);
  }
}
