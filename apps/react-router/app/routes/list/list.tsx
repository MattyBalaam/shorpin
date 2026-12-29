import {
  isParseError,
  parseSubmission,
  report,
  useForm,
  useFormData,
} from "@conform-to/react/future";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  href,
  isRouteErrorResponse,
  Outlet,
  type ShouldRevalidateFunctionArgs,
  useFetcher,
  useNavigation,
  useRevalidator,
  useRouteError,
  useSubmit,
} from "react-router";
import * as v from "valibot";
import { breadcrumb } from "~/components/breadcrumbs/breadcrumbs";
import { Form } from "~/components/form/form";
import { Items } from "~/components/items";
import { Link } from "~/components/link/link";
import { BinIcon, BrushIcon, GroupIcon } from "~/components/icon/icons";
import { ActionLabel, PageHeader } from "~/components/page-header/page-header";
import { removeViaConform, reorderViaConform } from "~/components/reorderable/reorder-strategies";
import { formDataToPairs } from "~/lib/form-data-codec";
import { groupByTag, listTags, withPickedTag } from "~/lib/item-tag";
import { isNetworkOrServerError } from "~/lib/network-error";
import { toItemRefs } from "~/lib/offline-merge";
import {
  dequeueMutations,
  enqueueListEdit,
  getListSnapshot,
  listQueuedMutations,
  listRouteKey,
} from "~/lib/offline-store.client";
import { withStaleVersionRetry } from "~/lib/version-guard.client";
import type { Route } from "./+types/list";
import type { BinOutletContext } from "./bin";
import { addsNewItem, zList } from "./data";
import type { ListLoaderData } from "./list.server";
import {
  confirmOpening,
  finishOpening,
  isAwaitingServer,
  isShowingSavedCopy,
  loadList,
  markListShown,
  sendEditsToSavedCopy,
  shownItems,
} from "./opening.client";
import { rebaseSubmission } from "./rebase-submission";

export { action, loader } from "./list.server";

import { toast } from "~/lib/toast";

export async function clientLoader({ params, request, serverLoader }: Route.ClientLoaderArgs) {
  const slug = params.list;

  // Cached fallbacks are flagged so reconnect sync never mistakes them for
  // fresh server state (see performRebaseSync).
  if (!navigator.onLine) {
    const cached = await getListSnapshot<ListLoaderData>(slug);
    if (cached) return { ...cached.serverData, fromCache: true };
  }

  try {
    return await loadList(slug, request.signal, serverLoader);
  } catch (error) {
    console.error("Error in clientLoader", error);

    if (isNetworkOrServerError(error)) {
      const cached = await getListSnapshot<ListLoaderData>(slug);
      if (cached) return { ...cached.serverData, fromCache: true };
    }
    throw error;
  }
}

// Runs on hydration too, to sync the IndexedDB snapshot and flag cached data
// (`fromCache`). There's no HydrateFallback, so the server renders the list
// itself, with its form: the page works before hydration, and without JS.
clientLoader.hydrate = true as const;

/**
 * Queues an edit that can't go to the server as it is: there's no connection,
 * or the list on screen is a saved copy the server hasn't confirmed yet
 * (`savedCopy`), when it's sent as soon as it has.
 */
async function queueEdit(
  slug: string,
  route: string,
  formData: FormData,
  { savedCopy }: { savedCopy: boolean },
) {
  const submission = parseSubmission(formData);

  const result = v.safeParse(zList, submission.payload);

  if (!result.success) {
    return {
      lastResult: report(submission, { error: { issues: result.issues } }),
    };
  }

  const cached = await getListSnapshot<ListLoaderData>(slug);
  if (!cached) {
    // No cached snapshot to offline-edit against — surface the original
    // connectivity failure rather than fabricate state we don't have.
    throw new Response("Service unavailable", { status: 503 });
  }

  const currentItems = result.output.items;
  // Same rule as the server action: only an add adds `new` (see addsNewItem).
  const toAdd = addsNewItem(formData) && Boolean(result.output.new);

  if (toAdd && result.output.new) {
    currentItems.push({
      // Reuse the add's own id: if this is the fallback for a request whose
      // response was lost, the server may already hold a row with it, and
      // the reconnect sync's replay then becomes a no-op.
      id: result.output.newId ?? crypto.randomUUID(),
      value: result.output.new,
    });
  }

  await enqueueListEdit(
    slug,
    {
      route,
      fields: formDataToPairs(formData),
      clientId: String(formData.get("clientId") ?? ""),
    },
    currentItems,
    shownItems(slug),
  );

  if (savedCopy) {
    void sendEditsToSavedCopy(slug);
  } else {
    toast.info("You're offline - changes saved locally");
  }

  return {
    queued: savedCopy ? ("until-loaded" as const) : ("offline" as const),
    lastResult: report(submission, {
      reset: toAdd,
      targetValue: {
        ...submission.payload,
        new: toAdd ? "" : (result.output.new ?? ""),
        items: currentItems,
      },
    }),
  };
}

// Names the queued edits a submission carries (see performRebaseSync). The
// server ignores it.
const SYNCED_SEQ = "syncedSeq";

// Sends of queued edits the server may refuse before the page stops trying.
const MAX_REJECTED_SYNCS = 5;

export async function clientAction({ params, request, serverAction }: Route.ClientActionArgs) {
  const slug = params.list;

  // Checked before anything is awaited: it's what the edit was made to.
  const offline = !navigator.onLine;
  const savedCopy = isShowingSavedCopy(slug);
  // From a clone, because serverAction consumes the original body.
  const formData = await request.clone().formData();

  if (offline) return queueEdit(slug, request.url, formData, { savedCopy: false });
  if (savedCopy) return queueEdit(slug, request.url, formData, { savedCopy: true });

  // navigator.onLine lags a dropped connection by seconds on mobile, so a
  // request can still fail with the browser reporting online. Fall back to
  // queueing (below) instead of hitting the error boundary. Safe even if the
  // server did apply the request and only the response was lost: the reconnect
  // sync rebases rather than replays, and adds carry a stable id.
  const syncedSeqs = formData.getAll(SYNCED_SEQ).map(Number);

  try {
    const result = await withStaleVersionRetry(serverAction);
    // Only here is it certain that the server has answered: a redirect (a
    // stale session's, to /login) or an aborted request throws instead. The
    // component can't tell: submit() resolves for both, and early if another
    // navigation or refresh interrupts it.
    if (syncedSeqs.length > 0) {
      // A failed save is returned, not thrown, whatever its status.
      if (result.lastResult.error) return { ...result, queued: "rejected" as const };
      await dequeueMutations(syncedSeqs);
    }
    return result;
  } catch (error) {
    if (!isNetworkOrServerError(error)) throw error;
    return queueEdit(slug, request.url, formData, { savedCopy: false });
  }
}

// Prevent revalidation when offline, but allow initial navigation to this route
export function shouldRevalidate({
  currentUrl,
  nextUrl,
  currentParams,
  nextParams,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  const isRevalidation = currentUrl.pathname === nextUrl.pathname;
  if (isRevalidation && typeof navigator !== "undefined" && !navigator.onLine) {
    return false;
  }
  // Opening or closing a child route (the style dialog) keeps the list's
  // data; saving there still revalidates it.
  if (!isRevalidation && currentParams.list === nextParams.list) {
    return defaultShouldRevalidate;
  }
  return true;
}

import { Actions } from "~/components/actions/actions";
import { Button } from "~/components/button/button";
import { SUBMIT_ACTION, useIsSubmitting } from "~/components/button/use-is-submitting";
import { ErrorState } from "~/components/error-state/error-state";
import * as errorStateStyles from "~/components/error-state/error-state.css";
import { useIsOnline } from "~/components/online-status/online-status";
import { ScrollArea } from "~/components/scroll-area/scroll-area";
import { TagCombobox } from "~/components/tag-combobox/tag-combobox";
import { Theme } from "~/components/theme/theme";
import { VisuallyHidden } from "~/components/visually-hidden/visually-hidden";
import * as styles from "./list.css";

export const handle = {
  breadcrumb: breadcrumb<Route.ComponentProps["loaderData"]>({
    label: (data) => data?.defaultValue?.name ?? "List",
  }),
};

export const meta: Route.MetaFunction = ({ loaderData }) => {
  const listName = loaderData?.defaultValue?.name;
  return [{ title: listName ? `${listName} | Shorpin` : "List | Shorpin" }];
};

export default function listNew({ actionData, loaderData, params }: Route.ComponentProps) {
  const defaultValue = loaderData.defaultValue;
  // Set by clientLoader, so not there while hydrating the server's own data.
  const fromCache = "fromCache" in loaderData && loaderData.fromCache;
  const lastResult = actionData?.lastResult;
  const slug = params.list;

  const { state, formData } = useNavigation();
  const isAdding = useIsSubmitting("add");

  // The "new" markers last the whole visit. Opening the list records the
  // view, so any reload after that (the realtime channel's join, a save,
  // another member's change) finds nothing newer than the open itself and
  // would clear them. Each load can only add markers; another list, or
  // coming back to this one, starts afresh.
  const [visitNewItems, setVisitNewItems] = useState(() => ({
    slug,
    loaded: loaderData.newItemIds,
    ids: loaderData.newItemIds,
  }));
  if (visitNewItems.slug !== slug) {
    setVisitNewItems({ slug, loaded: loaderData.newItemIds, ids: loaderData.newItemIds });
  } else if (visitNewItems.loaded !== loaderData.newItemIds) {
    setVisitNewItems({
      slug,
      loaded: loaderData.newItemIds,
      ids: [...new Set([...visitNewItems.ids, ...loaderData.newItemIds])],
    });
  }

  const { revalidate } = useRevalidator();
  const [clientId] = useState(() => {
    if (typeof sessionStorage !== "undefined") {
      const stored = sessionStorage.getItem("clientId");
      if (stored) return stored;
    }
    const arr = new Uint8Array(16);
    crypto.getRandomValues(arr);
    const id = Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.setItem("clientId", id);
    }
    return id;
  });

  // The server's rows the form last took, sent with every save so the server
  // can tell what this page changed (see changes-since.ts). Set only where the
  // form takes them: here for our own saves, and in applyServerItems. Not
  // read from loaderData, which the form can lag behind, so another member's
  // edit would look like ours; nor from the form, which has our changes in it.
  const [seen, setSeen] = useState({ items: toItemRefs(defaultValue.items), actionData });
  if (seen.actionData !== actionData) {
    const saved = actionData && "items" in actionData ? actionData.items : undefined;
    setSeen({ items: saved ?? seen.items, actionData });
  }

  const submit = useSubmit();
  const formRef = useRef<HTMLFormElement>(null);

  // Fetches fresh server state independently of this route's own loader, so
  // reconnect sync can rebase queued offline edits (see the effect below,
  // defined after useForm) without disturbing what's currently on screen.
  const syncFetcher = useFetcher<typeof clientLoader>();

  // Kicks off the fresh-data fetch when there's a queued edit to rebase —
  // the actual rebase-and-resubmit happens once syncFetcher resolves, in
  // the effect below. Wrapped in useEffectEvent so it can be triggered both
  // by a genuine offline→online transition (the common case, via onOnline)
  // and once on mount (covers a queue left behind by a stale-session
  // redirect mid-sync — see performRebaseSync's route check below — where
  // no further online/offline transition occurs once the user
  // re-authenticates and comes back).
  const syncIfPending = useEffectEvent(async () => {
    const queued = await listQueuedMutations(listRouteKey(slug));
    if (queued.length === 0) return;

    // Backoff retries (see retrySyncLater) come back through here too —
    // only announce the first attempt.
    const { attempt, rejected } = syncRetryRef.current;
    if (attempt === 0 && rejected === 0) toast.success("Back online - syncing changes");
    syncRequestedRef.current = true;
    syncFetcher.load(window.location.pathname);
  });

  const isOnline = useIsOnline({
    onOnline: () => {
      syncRetryRef.current.rejected = 0;
      void syncIfPending();
    },
  });

  useEffect(() => {
    if (isOnline) void syncIfPending();
    // Mount-only: retries whatever's already queued, regardless of how it
    // got left there. Online/offline transitions are covered by onOnline
    // above.
  }, []);

  const refreshOnceOpened = useRef(false);

  // Fetches the list again, or if it's still being opened, once it has been:
  // that request may predate whatever this refresh is for. Not simply when it's
  // answered (openingAnswered): that would interrupt the load about to show the
  // answer, holding it back until this one arrives too.
  const refresh = useEffectEvent(() => {
    if (isAwaitingServer(slug)) {
      refreshOnceOpened.current = true;
      return;
    }
    revalidate();
  });

  // Event response, separated from the subscription so the channel's lifetime
  // depends only on listId — reacting to a message shouldn't be reactive to
  // clientId/revalidate identity.
  const onBroadcastChanged = useEffectEvent((payload: { clientId?: string | null }) => {
    if (payload.clientId !== clientId) {
      toast.info("List updated by another user");
      refresh();
    }
  });

  // Broadcasts sent while this page couldn't receive them (a backgrounded or
  // suspended tab, a dropped socket) are never redelivered, so the list on
  // screen can silently miss other devices' changes. Refetch whenever we may
  // have missed something.
  const refreshFromServer = useEffectEvent(() => {
    if (navigator.onLine) refresh();
  });

  // Opened from its saved copy: load what the server is already sending.
  const loadServerCopy = useEffectEvent(() => {
    if (isShowingSavedCopy(slug)) revalidate();
  });

  useEffect(
    function trackShownList() {
      const markHidden = markListShown(slug);
      loadServerCopy();
      return markHidden;
    },
    [slug],
  );

  useEffect(
    function endOpening() {
      if (!fromCache) finishOpening(slug);
      if (refreshOnceOpened.current && !isAwaitingServer(slug)) {
        refreshOnceOpened.current = false;
        refresh();
      }
    },
    [loaderData, fromCache, slug],
  );

  useEffect(function refreshOnResume() {
    const controller = new AbortController();
    const { signal } = controller;

    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.visibilityState === "visible") refreshFromServer();
      },
      { signal },
    );
    // Restored from the back/forward cache: no visibilitychange, no loader.
    window.addEventListener(
      "pageshow",
      (event) => {
        if (event.persisted) refreshFromServer();
      },
      { signal },
    );

    return () => controller.abort();
  }, []);

  // Subscribe to broadcast for real-time updates
  useEffect(
    function subscribeToBroadcast() {
      const listId = loaderData.listId;
      if (!listId) return;

      let cancelled = false;
      let cleanup: (() => void) | undefined;

      import("~/lib/supabase.client")
        .then(({ realtimeClient }) => {
          if (cancelled) return;

          // SUBSCRIBED fires on the first join and again each time the
          // channel rejoins after a dropped connection. Anything broadcast
          // before then was missed, including between the loader's fetch
          // and this lazily-loaded channel's first join, so refetch each time.
          const channel = realtimeClient
            .channel(`list-${listId}`)
            .on("broadcast", { event: "changed" }, ({ payload }) => onBroadcastChanged(payload))
            .subscribe((status) => {
              if (status === "SUBSCRIBED") refreshFromServer();
            });

          cleanup = () => realtimeClient.removeChannel(channel);
        })
        .catch((error) => {
          console.error("Failed to load Supabase realtime client:", error);
        });

      return () => {
        cancelled = true;
        cleanup?.();
      };
    },
    [loaderData.listId],
  );

  const { form, fields, intent } = useForm(zList, {
    defaultValue,
    lastResult,
    shouldValidate: "onBlur",
    // Give every add a client-generated id (see toIdempotentAdd in
    // list.server.ts) so a retried or offline-queued add can't duplicate.
    // Set here rather than as a hidden input, since reorder/delete submit
    // the whole form and would carry a stale id along.
    onSubmit(event) {
      const { submitter } = event.nativeEvent as SubmitEvent;
      const addData = new FormData(event.currentTarget, submitter);
      if (addData.get(SUBMIT_ACTION) !== "add") return;

      event.preventDefault();
      addData.set(fields.newId.name, crypto.randomUUID());
      void submit(addData, { method: "POST" });
    },
  });

  // Once the independent fresh-data fetch above resolves, rebase our queued
  // offline edits onto it and resubmit as a single, collapsed submission —
  // see rebaseSubmission for how, and rebaseListItems for why we can't just
  // replay the stale snapshot(s).
  // Resilient to flapping connectivity: if the fetch fails, clientLoader
  // falls back to cached data, which is never rebased onto (see below) — the
  // sync retries until it gets genuinely fresh data. If the resubmission
  // itself goes out offline, clientAction re-queues it for the next reconnect.
  //
  // Guarded against re-entrancy: React Router revalidates every active
  // fetcher (including syncFetcher) after any action submission, so our own
  // resubmission below re-fires the effect that calls this function again —
  // syncInFlightRef ignores that re-entrant call rather than racing a second
  // rebase against the queue before the first one has dequeued it.
  //
  // For the same reason it only runs when syncIfPending asked for it: edits the
  // server refused are still queued when that revalidation lands, and would be
  // sent again at once, forever, rather than after retrySyncLater's delay.
  const syncInFlightRef = useRef(false);
  const syncRequestedRef = useRef(false);
  // `attempt` counts failed fetches, `rejected` saves the server refused.
  const syncRetryRef = useRef({ attempt: 0, rejected: 0, timer: 0 });

  useEffect(() => () => window.clearTimeout(syncRetryRef.current.timer), []);

  /** Starts the sync again, waiting longer after each failure. */
  const retrySyncLater = useEffectEvent((failures: number) => {
    const retry = syncRetryRef.current;
    window.clearTimeout(retry.timer);
    const delay = Math.min(1000 * 2 ** failures, 30_000);
    retry.timer = window.setTimeout(() => {
      if (navigator.onLine) void syncIfPending();
    }, delay);
  });

  const performRebaseSync = useEffectEvent(
    async (freshData: ListLoaderData & { fromCache: boolean }) => {
      if (syncInFlightRef.current || !syncRequestedRef.current) return;
      syncRequestedRef.current = false;

      // The fetch can fail just after reconnecting (the connection is still
      // settling) while the submit a moment later succeeds. clientLoader then
      // hands back the cached list, and rebasing onto that would submit a
      // snapshot that undoes other devices' edits and reorders made
      // meanwhile. Retry with backoff instead.
      if (freshData.fromCache) {
        retrySyncLater(syncRetryRef.current.attempt++);
        return;
      }
      syncRetryRef.current.attempt = 0;

      syncInFlightRef.current = true;

      try {
        const routeKey = listRouteKey(slug);
        const queued = await listQueuedMutations(routeKey);
        if (queued.length === 0) return;

        const cached = await getListSnapshot<ListLoaderData>(slug);
        const baseline = cached?.baseline ?? [];
        const desired = cached?.desired ?? baseline;
        const freshItems = toItemRefs(freshData.defaultValue.items);

        if (!formRef.current) return;

        // Built from the rebased items rather than read back from the form
        // after updating it: this runs from an effect, where there's no
        // reliable moment by which React has rendered the update.
        const syncData = new FormData(formRef.current);
        const rebased = rebaseSubmission(syncData, { baseline, desired, fresh: freshItems });
        intent.update({ name: fields.items.name, value: rebased });

        // Based on fresh data, so clientAction can send it.
        confirmOpening(slug);

        // clientAction drops these from the queue once the server has them.
        for (const { seq } of queued) syncData.append(SYNCED_SEQ, String(seq));

        try {
          await submit(syncData, { method: "POST" });
        } catch (error) {
          console.error("Error syncing offline edits", error);
        }
      } finally {
        syncInFlightRef.current = false;
      }
    },
  );

  useEffect(
    function replayRebasedOfflineEdits() {
      if (syncFetcher.state === "idle" && syncFetcher.data) {
        void performRebaseSync(syncFetcher.data);
      }
    },
    [syncFetcher.state, syncFetcher.data],
  );

  const itemsKey = defaultValue.items.map((i) => `${i.id}:${i.value}`).join(",");

  // Track the actionData last seen by the sync below, to detect when an items
  // change came from our own action (Conform already applied it via lastResult).
  const prevActionDataRef = useRef(actionData);

  // Push server items into Conform. An effect-event so the sync can read
  // isOnline/actionData/fields without making the effect reactive to them —
  // the only signal that should re-run it is the items themselves changing.
  const applyServerItems = useEffectEvent(() => {
    // Don't overwrite local changes when offline. The saved copy is let
    // through: offline, only opening a list loads it. After a reload the
    // service worker's page comes first and can be older, and an edit made to
    // its rows would delete everything added since.
    if (!isOnline && !fromCache) {
      return;
    }

    // Skip if this update came from our own action - Conform already handled it via lastResult
    const actionDataJustChanged = prevActionDataRef.current !== actionData;
    if (actionDataJustChanged && actionData?.lastResult) {
      return;
    }

    // Ensure form element exists before updating
    if (!formRef.current) {
      return;
    }

    intent.update({ name: fields.items.name, value: defaultValue.items });
    setSeen({ items: toItemRefs(defaultValue.items), actionData });
  });

  // Note: deliberately NOT reactive to isOnline — on reconnect, defaultValue is
  // stale (revalidation is blocked offline); the reconnect listener's fetch →
  // revalidate path delivers fresh items, which re-fires this via itemsKey.
  useEffect(
    function updateFormWithNewValues() {
      applyServerItems();
    },
    [itemsKey],
  );

  // An edit queued because its request failed while navigator.onLine still
  // said online (see clientAction) gets no offline→online transition to
  // trigger the sync, so start it here; performRebaseSync backs off until
  // the server is reachable again.
  useEffect(
    function syncFallbackQueuedEdit() {
      if (!actionData) return;
      if (!("queued" in actionData)) {
        // Saves are getting through again.
        if (!actionData.lastResult.error) syncRetryRef.current.rejected = 0;
        return;
      }
      if (actionData.queued === "rejected") {
        const retry = syncRetryRef.current;
        retry.rejected += 1;
        // It may never succeed, so stop in the end. The edits stay queued for
        // the next reconnect, or the next time the list is opened.
        if (retry.rejected < MAX_REJECTED_SYNCS) retrySyncLater(retry.rejected - 1);
        else toast.error("Couldn't save your changes - they're kept on this device for now");
        return;
      }
      if (!navigator.onLine) return;
      if (actionData.queued === "offline") {
        void syncIfPending();
        return;
      }
      // Already being sent (see queueEdit); only needs help if that fails.
      void sendEditsToSavedCopy(slug).then((sent) => {
        if (!sent) void syncIfPending();
      });
    },
    [actionData],
  );

  // Bookkeeping runs after the sync effect in the same commit, so the
  // comparison above sees the previous actionData.
  useEffect(
    function trackActionData() {
      prevActionDataRef.current = actionData;
    },
    [actionData],
  );

  const edited =
    useFormData(form.id, (formData) => {
      // While a removed row unmounts before the rest are renumbered, the
      // form briefly skips an index (items[1] with no items[0]). Conform
      // 1.21.5 throws on that, and this runs during render, so it would
      // replace the page with the error boundary. Nothing reads as edited
      // for that moment; the next change re-runs this with whole names.
      let submission;
      try {
        submission = parseSubmission(formData);
      } catch (error) {
        if (isParseError(error)) return [];
        throw error;
      }

      const result = v.safeParse(zList, submission.payload);

      if (!result.success) {
        return [];
      }

      return defaultValue.items
        .filter(
          ({ value, id }) => result.output.items?.find((item) => item?.id === id)?.value !== value,
        )
        .map(({ id }) => id);
    }) || [];

  const reorder = reorderViaConform({
    fieldName: fields.items.name,
    items: defaultValue.items,
    intent,
    submit,
    formRef,
  });

  // A one-off reorder, saved through the same path as a drag, so the grouped
  // order is shared with every member rather than being a local view.
  function groupItemsByTag() {
    if (state !== "idle") {
      toast.info("Still saving - try again in a moment");
      return;
    }

    const grouped = groupByTag(defaultValue.items);
    if (grouped.every((id, index) => id === defaultValue.items[index]?.id)) {
      toast.info("Already grouped by tag");
      return;
    }

    reorder.onReorder(grouped);
    reorder.onComplete();
  }

  const tags = listTags(defaultValue.items);
  const newInputRef = useRef<HTMLInputElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  // React state rather than a form field, so Conform's reset after each add
  // leaves it alone: the tag stays for the next add (until a reload), for
  // adding a run of items with one tag.
  const [newTag, setNewTag] = useState("");

  // The tag combobox has no name of its own: before the form is read, its tag
  // is folded into the typed value as `[tag]` (see item-tag.ts), so every
  // add path (online, queued offline, replay) carries it unchanged.
  function applyPickedTag() {
    const input = newInputRef.current;
    if (!input) return;
    input.value = withPickedTag(input.value, newTag);
  }

  // Delete shrinks the items field (once the row's exit animation finishes —
  // see items.tsx) then submits, naming the removed id in deletedIds.
  const onRemove = removeViaConform({
    fieldName: fields.items.name,
    deletedIdsFieldName: fields.deletedIds.name,
    items: defaultValue.items,
    intent,
    submit,
    formRef,
  });

  // Undelete from the bin (routes/list/bin.tsx), lent through the Outlet's
  // context: it re-adds the value through the normal add path, with the list
  // form's current items. So the value returns as a fresh item at the end of
  // the list.
  // Guarded against firing while another save is in flight: two overlapping
  // navigations to the same route race, and the earlier one's stale response
  // can land after the undelete's and wipe the re-added item back out.
  function readd(value: string) {
    const formElement = formRef.current;
    if (!formElement) return;
    if (state !== "idle") {
      toast.info("Still saving - try again in a moment");
      return;
    }

    const undeleteData = new FormData(formElement);
    undeleteData.set(fields.new.name, value);
    undeleteData.set(fields.newId.name, crypto.randomUUID());
    undeleteData.set(SUBMIT_ACTION, "undelete");
    submit(undeleteData, { method: "POST" });
  }

  // Spans the add's action and the revalidation after it, not just
  // "submitting": Items keeps the placeholder until the saved row arrives.
  const submitAction = state === "idle" ? null : formData?.get(SUBMIT_ACTION);
  const pendingAdd =
    submitAction === "add" || submitAction === "undelete"
      ? {
          id: String(formData?.get(fields.newId.name) ?? ""),
          value: String(formData?.get(fields.new.name) ?? ""),
        }
      : null;

  return (
    <Theme
      defaultPrimary={defaultValue.themePrimary}
      defaultSecondary={defaultValue.themeSecondary}
    >
      <PageHeader
        compactBelow="27rem"
        actions={[
          <Link
            key="style"
            variant="outline"
            to={href("/lists/:list/style", { list: params.list })}
          >
            <BrushIcon />
            <ActionLabel>Style</ActionLabel>
          </Link>,
          <Theme.Button key="colours" formId={form.id} />,
          <Button key="group" variant="outline" type="button" onClick={groupItemsByTag}>
            <GroupIcon />
            <ActionLabel>Group</ActionLabel>
          </Button>,
        ]}
      />

      <Form
        {...form.props}
        ref={formRef}
        method="POST"
        className={styles.form}
        onSubmitCapture={applyPickedTag}
      >
        {/* hidden submit button captures Enter key presses to add a new item,
            with or without JS: as the form's first submit button, it's the
            one implicit submission presses. submitAction is a plain
            (non-reserved) field that says "this submission is an add": the
            server and the offline queue add fields.new only then (see
            addsNewItem in data.ts), and it drives the pendingItem skeleton
            and Add spinner below. */}
        <VisuallyHidden>
          <button type="submit" name={SUBMIT_ACTION} value="add">
            Update
          </button>
        </VisuallyHidden>

        <input
          name={fields.name.name}
          id={fields.name.id}
          defaultValue={fields.name.defaultValue}
          type="hidden"
        />
        <input name="clientId" value={clientId} type="hidden" />
        {/* Every submission names its deletions in deletedIds, so the server
            keeps rows this page hasn't seen rather than reading them as
            deleted (see toRpcPayload in list.server.ts). */}
        <input name={fields.explicitDeletes.name} value="true" type="hidden" />
        <input name={fields.seen.name} value={JSON.stringify(seen.items)} type="hidden" />
        <Theme.Fields
          fieldNames={{
            primary: fields.themePrimary.name,
            secondary: fields.themeSecondary.name,
          }}
        />

        <ScrollArea>
          <Items
            fieldMetadata={fields.items}
            edited={edited}
            newItems={visitNewItems.ids}
            pendingItem={pendingAdd}
            onReorder={reorder.onReorder}
            onReorderComplete={reorder.onComplete}
            onRemove={onRemove}
            tags={tags}
            reorderable
          />
        </ScrollArea>

        <Actions>
          <div className={styles.actions}>
            <VisuallyHidden>
              <label htmlFor={fields.new.id}>New item</label>
            </VisuallyHidden>
            <input
              ref={newInputRef}
              name={fields.new.name}
              id={fields.new.id}
              autoFocus
              autoComplete="off"
              className={styles.addInput}
            />
            <TagCombobox
              label="Tag"
              hideLabel
              placement="above"
              placeholder="No tag"
              className={styles.addTag}
              inputClassName={`${styles.addInput} ${styles.addTagInput}`}
              tags={tags}
              value={newTag}
              onChange={setNewTag}
              // Enter adds, like Enter in the item input.
              onEnter={() => addButtonRef.current?.form?.requestSubmit(addButtonRef.current)}
            />
            <Button
              ref={addButtonRef}
              type="submit"
              value="add"
              name={SUBMIT_ACTION}
              isSubmitting={isAdding}
              variant="solid"
              className={styles.addButton}
            >
              Add
            </Button>

            <Link
              variant="outline"
              to={href("/lists/:list/bin", { list: params.list })}
              className={styles.binLink}
            >
              <BinIcon />
              <VisuallyHidden>Bin</VisuallyHidden>
            </Link>
          </div>
        </Actions>
      </Form>
      {/* The style and bin dialogs (routes/list/style.tsx, bin.tsx), outside
          the list form. */}
      <Outlet context={{ readd } satisfies BinOutletContext} />
    </Theme>
  );
}

export function ErrorBoundary() {
  const error = useRouteError();

  if (isRouteErrorResponse(error) && error.status === 404) {
    return (
      <div className={errorStateStyles.errorState}>
        <p>{error.data?.message ?? "List not found."}</p>
        <Link to={href("/")}>Back to home</Link>
      </div>
    );
  }

  return <ErrorState error={error} />;
}
