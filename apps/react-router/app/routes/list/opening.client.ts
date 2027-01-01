import { href } from "react-router";
import { pairsToFormData } from "~/lib/form-data-codec";
import { isSuccessfulReplay } from "~/lib/mutation-replay";
import { type ListItemRef, toItemRefs } from "~/lib/offline-merge";
import {
  confirmListEdits,
  getListSnapshot,
  listQueuedMutations,
  listRouteKey,
  saveListSnapshot,
} from "~/lib/offline-store.client";
import type { ListLoaderData } from "./list.server";
import type { PreloadedList } from "./preload";
import { rebaseSubmission } from "./rebase-submission";

// Opening a list shows its saved copy at once, while the server's answer is
// still on its way (README "Opening a list"). This module holds that request,
// which outlives the navigation that started it, and any edits made before it
// answers.

interface Opening {
  slug: string;
  /**
   * What edits made meanwhile are based on: the saved copy's items, then
   * those last sent.
   */
  shown: ListItemRef[];
  /** The opening request. Its answer has the visit's "new" markers. */
  fresh: Promise<ListLoaderData>;
  /** Whether `fresh` has settled, either way. */
  answered: boolean;
  /** Whether a load has already returned `fresh`. */
  claimed: boolean;
  /** Set once edits can go straight to the server again. */
  confirmed: boolean;
  /** Whether edits have been sent, which makes `fresh` out of date. */
  sent: boolean;
  /** Edits being sent, resolving to whether the server has them all. */
  sending: Promise<boolean> | null;
}

let opening: Opening | null = null;

/** The list on screen, so a load can tell opening one from refreshing it. */
let shownSlug: string | null = null;

/**
 * A page loaded at a list hydrates from the server's own data, without a
 * request, so there's nothing to be gained from the saved copy. root.tsx sets
 * the attribute once the page has hydrated.
 */
function isHydrating() {
  return document.documentElement.dataset.hydratedPath === undefined;
}

/** Bumped by abandonOpening, so a late answer isn't saved after signing out. */
let generation = 0;

async function loadAndSave(slug: string, serverLoader: () => Promise<ListLoaderData>) {
  const startedIn = generation;
  const data = await serverLoader();
  if (startedIn === generation) {
    await saveListSnapshot(slug, data.listId, data, toItemRefs(data.defaultValue.items));
  }
  return data;
}

/**
 * Lists opened since home last heard from the server, whose saved unread
 * counts are out of date.
 */
const viewedSlugs = new Set<string>();

export function markListShown(slug: string) {
  shownSlug = slug;
  // Offline, the server doesn't know about the view.
  if (navigator.onLine) viewedSlugs.add(slug);
  return () => {
    if (shownSlug === slug) shownSlug = null;
  };
}

/** True while a list is on screen, so also while navigating away from it. */
export function isListShown() {
  return shownSlug !== null;
}

/** The lists viewed so far, for home to pass to forgetViewed once it has reloaded. */
export function viewedLists(): ReadonlySet<string> {
  return new Set(viewedSlugs);
}

/** Home's counts from the server now include these views. */
export function forgetViewed(slugs: ReadonlySet<string>) {
  for (const slug of slugs) viewedSlugs.delete(slug);
}

/** True while `slug` shows its saved copy, so its edits can't be sent as they are. */
export function isShowingSavedCopy(slug: string) {
  return opening?.slug === slug && !opening.confirmed;
}

/**
 * True until the opening request is answered. Loading again before then would
 * hold its answer back until the second one arrived too.
 */
export function isAwaitingServer(slug: string) {
  return opening?.slug === slug && !opening.answered;
}

/** The saved items on screen, for edits to be based on. */
export function shownItems(slug: string) {
  return opening?.slug === slug ? opening.shown : undefined;
}

/** Edits to `slug` are based on fresh data from here on. */
export function confirmOpening(slug: string) {
  if (opening?.slug === slug) opening.confirmed = true;
}

/** The server's answer is on screen, markers included. */
export function finishOpening(slug: string) {
  if (opening?.slug === slug) opening = null;
}

/** For signing out: whatever is on its way belongs to the old session. */
export function abandonOpening() {
  generation += 1;
  opening = null;
  viewedSlugs.clear();
}

/**
 * Resolves once an opening request has been answered. Home waits for it: the
 * request records the view, so asking sooner could still count the list just
 * opened as unread.
 */
export async function openingAnswered() {
  await opening?.fresh.catch(() => {});
}

/**
 * The list route's data while online: the saved copy when opening a list that
 * has one, otherwise the server's.
 */
export async function loadList(
  slug: string,
  signal: AbortSignal,
  serverLoader: () => Promise<ListLoaderData>,
) {
  const isOpening = shownSlug !== slug && !isHydrating();

  if (!isOpening) return { ...(await refreshList(slug, serverLoader)), fromCache: false };

  opening = null;
  // Called before anything is awaited, while the browser is still on the page
  // being left: the server records a view unless the Referer is this list.
  const fresh = loadAndSave(slug, serverLoader);
  // Handled by whichever load claims it.
  fresh.catch(() => {});

  const [saved, queued] = await Promise.all([
    getListSnapshot<ListLoaderData>(slug),
    listQueuedMutations(listRouteKey(slug)),
  ]);
  // Edits still queued from an offline session sync against fresh data.
  if (!saved || queued.length > 0) return { ...(await fresh), fromCache: false };

  signal.throwIfAborted();
  const started: Opening = {
    slug,
    shown: toItemRefs(saved.serverData.defaultValue.items),
    fresh,
    answered: false,
    claimed: false,
    confirmed: false,
    sent: false,
    sending: null,
  };
  opening = started;
  const markAnswered = () => {
    started.answered = true;
  };
  void fresh.then(markAnswered, markAnswered);

  // The saved markers may be from an earlier visit, which has since seen them.
  // The server's answer brings this visit's.
  return { ...saved.serverData, newItemIds: [], fromCache: true };
}

/**
 * The list route's data without the server: the saved copy with any queued
 * edits applied. The next edit is saved as what's on screen plus its own
 * change, so one missing from there would be undone by it, not just hidden.
 */
export async function loadSavedCopy(slug: string) {
  const [saved, queued] = await Promise.all([
    getListSnapshot<ListLoaderData>(slug),
    listQueuedMutations(listRouteKey(slug)),
  ]);
  if (!saved) return null;

  const { serverData, desired } = saved;
  const latest = queued.at(-1);
  if (!latest) return { ...serverData, fromCache: true };

  const { defaultValue } = serverData;
  const itemsById = new Map(defaultValue.items.map((item) => [item.id, item]));
  // Every save carries the list's colours, so the last one has the latest.
  const fields = pairsToFormData(latest.fields);

  return {
    ...serverData,
    defaultValue: {
      ...defaultValue,
      items: desired.map(({ id, value }, sortOrder) => ({
        ...(itemsById.get(id) ?? { state: "active" as const, updatedAt: latest.queuedAt }),
        id,
        value,
        sortOrder,
      })),
      themePrimary: String(fields.get("themePrimary") ?? "") || defaultValue.themePrimary,
      themeSecondary: String(fields.get("themeSecondary") ?? "") || defaultValue.themeSecondary,
    },
    fromCache: true,
  };
}

async function refreshList(slug: string, serverLoader: () => Promise<ListLoaderData>) {
  const current = opening?.slug === slug ? opening : null;
  if (!current) return loadAndSave(slug, serverLoader);

  // Edits first, or this load would put back what they changed.
  const wasSending = current.sending !== null;
  await current.sending;

  if (!current.claimed && !wasSending) {
    current.claimed = true;
    return current.fresh;
  }

  // Newer than the opening request's answer, but only that one has the
  // markers: it recorded the view, so nothing is new to later loads.
  const [opened, latest] = await Promise.all([
    current.fresh.catch(() => null),
    loadAndSave(slug, serverLoader),
  ]);
  return {
    ...latest,
    newItemIds: [...new Set([...(opened?.newItemIds ?? []), ...latest.newItemIds])],
  };
}

/**
 * Sends the edits queued while the saved copy was on screen, rebased onto the
 * server's answer. Not tied to the page, so leaving it doesn't strand them;
 * if this fails they stay queued, like edits made offline.
 */
export function sendEditsToSavedCopy(slug: string): Promise<boolean> {
  const current = opening;
  if (current?.slug !== slug) return Promise.resolve(false);

  current.sending ??= sendQueued(current).finally(() => {
    current.sending = null;
  });
  return current.sending;
}

/** The list as the server has it now, without recording a view. */
async function fetchItems(slug: string) {
  const response = await fetch(href("/preload-lists"), { redirect: "manual" });
  if (!response.ok) return null;
  const lists = (await response.json()) as PreloadedList[];
  const list = lists.find((candidate) => candidate.slug === slug);
  return list ? toItemRefs(list.data.defaultValue.items) : null;
}

async function sendQueued(current: Opening) {
  const { slug } = current;
  try {
    const opened = toItemRefs((await current.fresh).defaultValue.items);

    // Again until none are left: more can be queued while a request is out.
    while (true) {
      const [queued, snapshot] = await Promise.all([
        listQueuedMutations(listRouteKey(slug)),
        getListSnapshot<ListLoaderData>(slug),
      ]);
      const latest = queued.at(-1);
      if (!latest) return true;
      if (!snapshot) return false;

      // Other members may have changed the list since the last batch went.
      const freshItems = current.sent ? await fetchItems(slug) : opened;
      if (!freshItems) return false;

      const body = pairsToFormData(latest.fields);
      rebaseSubmission(body, {
        baseline: snapshot.baseline,
        desired: snapshot.desired,
        fresh: freshItems,
      });
      current.sent = true;
      const response = await fetch(latest.route, { method: "POST", body });
      if (!isSuccessfulReplay(response)) return false;
      // Before anything is awaited, so an edit made next is based on it.
      current.shown = snapshot.desired;
      await confirmListEdits(
        slug,
        queued.map(({ seq }) => seq),
        snapshot.desired,
      );
    }
  } catch (error) {
    console.warn("Couldn't send edits made while the list was loading", error);
    return false;
  }
}
