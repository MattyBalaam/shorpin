import type { SerializedFormData } from "./form-data-codec";
import { requestToPromise, STORES, tx } from "./idb.client";
import type { ListItemRef } from "./offline-merge";

export interface HomeSnapshot<TListItem = unknown> {
  id: "home";
  userId: string;
  updatedKey: number;
  lists: TListItem[];
  waitlistCount: number;
  cachedAt: number;
}

export interface ListSnapshot<TLoaderData = unknown> {
  slug: string;
  listId: string;
  /** Last successful loader payload, cached verbatim for offline reads. */
  serverData: TLoaderData;
  /** id/value projection of serverData's items, frozen the moment we go offline. */
  baseline: ListItemRef[];
  baselineFetchedAt: number;
  /** Net local edits — what we'd submit right now if asked to. */
  desired: ListItemRef[];
  cachedAt: number;
}

export type QueuedMutationKind = "list-mutate" | "create-list" | "reorder-lists";

export function listRouteKey(slug: string) {
  return `list:${slug}` as const;
}

export interface QueuedMutation {
  seq: number;
  route: string;
  routeKey: "home" | `list:${string}`;
  kind: QueuedMutationKind;
  fields: SerializedFormData;
  clientId: string;
  queuedAt: number;
}

export async function getHomeSnapshot<TListItem>(): Promise<HomeSnapshot<TListItem> | undefined> {
  return tx(STORES.homeCache, "readonly", (transaction) =>
    requestToPromise(
      transaction.objectStore(STORES.homeCache).get("home") as IDBRequest<
        HomeSnapshot<TListItem> | undefined
      >,
    ),
  );
}

export async function putHomeSnapshot<TListItem>(snapshot: HomeSnapshot<TListItem>): Promise<void> {
  await tx(STORES.homeCache, "readwrite", (transaction) => {
    transaction.objectStore(STORES.homeCache).put(snapshot);
  });
}

export async function getListSnapshot<TLoaderData>(
  slug: string,
): Promise<ListSnapshot<TLoaderData> | undefined> {
  return tx(STORES.listSnapshots, "readonly", (transaction) =>
    requestToPromise(
      transaction.objectStore(STORES.listSnapshots).get(slug) as IDBRequest<
        ListSnapshot<TLoaderData> | undefined
      >,
    ),
  );
}

/**
 * Saves a list the server just sent. With nothing queued, `baseline` and
 * `desired` track it 1:1. With edits queued they're left alone: they only
 * advance once those edits have reached the server. One transaction, so an
 * edit can't be queued between the check and the write.
 */
export async function saveListSnapshot<TLoaderData>(
  slug: string,
  listId: string,
  serverData: TLoaderData,
  items: ListItemRef[],
): Promise<void> {
  await tx([STORES.listSnapshots, STORES.mutationQueue], "readwrite", async (transaction) => {
    const store = transaction.objectStore(STORES.listSnapshots);
    const [queued, existing] = await Promise.all([
      requestToPromise(
        transaction.objectStore(STORES.mutationQueue).index("routeKey").count(listRouteKey(slug)),
      ),
      requestToPromise(store.get(slug) as IDBRequest<ListSnapshot | undefined>),
    ]);
    const now = Date.now();
    const pending = queued > 0 ? existing : undefined;

    store.put({
      slug,
      listId,
      serverData,
      baseline: pending?.baseline ?? items,
      baselineFetchedAt: pending?.baselineFetchedAt ?? now,
      desired: pending?.desired ?? items,
      cachedAt: now,
    } satisfies ListSnapshot);
  });
}

/**
 * Saves snapshots downloaded in the background (see preload-lists.client.ts),
 * and removes those of lists the user no longer has. Gives way to anything that
 * happened since the download began at `startedAt`:
 *
 * - a list with queued offline edits, whose baseline/desired must survive
 *   until they sync, keeps its snapshot;
 * - so does a list opened meanwhile, whose own load is newer;
 * - nothing changes once `userId` has signed out (clearAllOfflineData
 *   removes the home snapshot along with the rest).
 *
 * One transaction, so none of those can change between the check and the write.
 */
export async function putPreloadedListSnapshots(
  userId: string,
  startedAt: number,
  snapshots: ListSnapshot[],
): Promise<void> {
  await tx(
    [STORES.homeCache, STORES.listSnapshots, STORES.mutationQueue],
    "readwrite",
    async (transaction) => {
      const home = await requestToPromise(
        transaction.objectStore(STORES.homeCache).get("home") as IDBRequest<
          HomeSnapshot | undefined
        >,
      );
      if (home?.userId !== userId) return;

      const store = transaction.objectStore(STORES.listSnapshots);
      const queue = transaction.objectStore(STORES.mutationQueue).index("routeKey");

      await Promise.all(
        snapshots.map(async (snapshot) => {
          const [queued, existing] = await Promise.all([
            requestToPromise(queue.count(listRouteKey(snapshot.slug))),
            requestToPromise(store.get(snapshot.slug) as IDBRequest<ListSnapshot | undefined>),
          ]);
          if (queued > 0 || (existing && existing.cachedAt >= startedAt)) return;
          store.put(snapshot);
        }),
      );

      const current = new Set(snapshots.map(({ slug }) => slug));
      const saved = await requestToPromise(store.getAll() as IDBRequest<ListSnapshot[]>);
      await Promise.all(
        saved.map(async ({ slug, cachedAt }) => {
          if (current.has(slug) || cachedAt >= startedAt) return;
          if ((await requestToPromise(queue.count(listRouteKey(slug)))) > 0) return;
          store.delete(slug);
        }),
      );
    },
  );
}

// The Background Sync API isn't part of TypeScript's built-in DOM lib.
interface SyncManager {
  register(tag: string): Promise<void>;
}

export async function enqueueMutation(
  entry: Omit<QueuedMutation, "seq" | "queuedAt">,
): Promise<number> {
  const seq = await tx(STORES.mutationQueue, "readwrite", (transaction) =>
    requestToPromise(
      transaction.objectStore(STORES.mutationQueue).add({
        ...entry,
        queuedAt: Date.now(),
      }) as IDBRequest<number>,
    ),
  );

  registerQueueDrain();

  return seq;
}

/**
 * Queues an edit to a list, with the items it should end up with. `baseline`
 * is what the edit was made to, when that isn't the last list the server
 * sent; it only counts for the first edit of a run. One transaction, so a
 * load saving its result (saveListSnapshot) can't land in the middle.
 */
export async function enqueueListEdit(
  slug: string,
  entry: Omit<QueuedMutation, "seq" | "queuedAt" | "routeKey" | "kind">,
  desired: ListItemRef[],
  baseline?: ListItemRef[],
): Promise<void> {
  await tx([STORES.listSnapshots, STORES.mutationQueue], "readwrite", async (transaction) => {
    const store = transaction.objectStore(STORES.listSnapshots);
    const queue = transaction.objectStore(STORES.mutationQueue);
    const routeKey = listRouteKey(slug);
    const [queued, existing] = await Promise.all([
      requestToPromise(queue.index("routeKey").count(routeKey)),
      requestToPromise(store.get(slug) as IDBRequest<ListSnapshot | undefined>),
    ]);
    if (existing) {
      store.put({
        ...existing,
        baseline: queued === 0 && baseline ? baseline : existing.baseline,
        desired,
      });
    }
    queue.add({ ...entry, routeKey, kind: "list-mutate", queuedAt: Date.now() });
  });

  registerQueueDrain();
}

function registerQueueDrain() {
  // Best-effort backstop so a queued mutation can still drain (for the
  // simple kinds app/sw.ts's `sync` listener handles) even if the tab
  // closes before reconnecting. No effect on Safari/iOS (no SyncManager
  // there) — the `online` event listener (useIsOnline) remains the primary,
  // universal trigger regardless. Deliberately NOT awaited: the mutation is
  // already durably queued above, and navigator.serviceWorker.ready has no
  // bound on how long it can take to settle — awaiting it here would let a
  // purely best-effort registration step stall the actual offline write.
  if ("serviceWorker" in navigator && "SyncManager" in window) {
    navigator.serviceWorker.ready
      .then((registration) =>
        (registration as ServiceWorkerRegistration & { sync: SyncManager }).sync.register(
          "drain-mutation-queue",
        ),
      )
      .catch(() => {
        // Best-effort only.
      });
  }
}

export async function listQueuedMutations(routeKey?: string): Promise<QueuedMutation[]> {
  return tx(STORES.mutationQueue, "readonly", (transaction) => {
    const store = transaction.objectStore(STORES.mutationQueue);
    const source = routeKey
      ? (store.index("routeKey").getAll(routeKey) as IDBRequest<QueuedMutation[]>)
      : (store.getAll() as IDBRequest<QueuedMutation[]>);
    return requestToPromise(source);
  });
}

export async function dequeueMutations(seqs: number[]): Promise<void> {
  await tx(STORES.mutationQueue, "readwrite", (transaction) => {
    const store = transaction.objectStore(STORES.mutationQueue);
    for (const seq of seqs) store.delete(seq);
  });
}

/**
 * Drops a list's queued edits once the server has them. Any queued since are
 * from here on based on `sent`, the items those edits ended up with, so
 * sending them doesn't apply the first ones again.
 */
export async function confirmListEdits(
  slug: string,
  seqs: number[],
  sent: ListItemRef[],
): Promise<void> {
  await tx([STORES.listSnapshots, STORES.mutationQueue], "readwrite", async (transaction) => {
    const queue = transaction.objectStore(STORES.mutationQueue);
    for (const seq of seqs) queue.delete(seq);

    const store = transaction.objectStore(STORES.listSnapshots);
    const existing = await requestToPromise(
      store.get(slug) as IDBRequest<ListSnapshot | undefined>,
    );
    if (existing) store.put({ ...existing, baseline: sent });
  });
}

/**
 * Wipes all three stores — used on logout so a shared device doesn't leak
 * one account's cached lists/queued edits into the next session.
 */
export async function clearAllOfflineData(): Promise<void> {
  await tx(
    [STORES.homeCache, STORES.listSnapshots, STORES.mutationQueue],
    "readwrite",
    (transaction) => {
      transaction.objectStore(STORES.homeCache).clear();
      transaction.objectStore(STORES.listSnapshots).clear();
      transaction.objectStore(STORES.mutationQueue).clear();
    },
  );
}
