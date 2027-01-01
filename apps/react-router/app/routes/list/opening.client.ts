import { toItemRefs } from "~/lib/offline-merge";
import { getListSnapshot, saveListSnapshot } from "~/lib/offline-store.client";
import type { ListLoaderData } from "./list.server";
import { withQueuedEdits } from "./queued-edits.client";
import { listSyncSettled } from "./sync.client";

// Opening a list shows its saved copy at once, while the server's answer is
// still on its way (README "Opening a list"). This module holds that request,
// which outlives the navigation that started it. Edits made before it answers
// are queued, like those made offline (see clientAction in list.tsx).

interface Opening {
  slug: string;
  /** The opening request. Its answer has the visit's "new" markers. */
  fresh: Promise<ListLoaderData>;
  /** Whether `fresh` has settled, either way. */
  answered: boolean;
  /** Whether a load has already returned `fresh`. */
  claimed: boolean;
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
  return opening?.slug === slug;
}

/**
 * True until the opening request is answered. Loading again before then would
 * hold its answer back until the second one arrived too.
 */
export function isAwaitingServer(slug: string) {
  return opening?.slug === slug && !opening.answered;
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

  const saved = await loadSavedCopy(slug);
  if (!saved) return { ...(await fresh), fromCache: false };

  signal.throwIfAborted();
  const started: Opening = {
    slug,
    fresh,
    answered: false,
    claimed: false,
  };
  opening = started;
  const markAnswered = () => {
    started.answered = true;
  };
  void fresh.then(markAnswered, markAnswered);

  // The saved markers may be from an earlier visit, which has since seen them.
  // The server's answer brings this visit's.
  return { ...saved, newItemIds: [] };
}

/** The list route's data without the server, queued edits included. */
export async function loadSavedCopy(slug: string) {
  const saved = await getListSnapshot<ListLoaderData>(slug);
  return saved && { ...(await withQueuedEdits(slug, saved.serverData)), fromCache: true };
}

async function refreshList(slug: string, serverLoader: () => Promise<ListLoaderData>) {
  const current = opening?.slug === slug ? opening : null;
  const opened = await current?.fresh.catch(() => null);

  // Edits on their way first, so the answer has them: the opening request's
  // won't.
  const waited = await listSyncSettled();

  if (current && !current.claimed && !waited) {
    current.claimed = true;
    return withQueuedEdits(slug, await current.fresh);
  }

  const latest = await loadAndSave(slug, serverLoader);
  // Only the opening request's answer has the markers: it recorded the view,
  // so nothing is new to later loads.
  const newItemIds = [...new Set([...(opened?.newItemIds ?? []), ...latest.newItemIds])];
  return withQueuedEdits(slug, { ...latest, newItemIds });
}
