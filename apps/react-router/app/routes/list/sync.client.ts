import { dismissNotification, OFFLINE_NOTIFICATION, toast } from "~/lib/toast";
import { hasListEdits, sendListEdits } from "./queued-edits.client";

// When the page sends queued list edits, and what follows. Started by the app
// layout (components/list-sync), whichever page is open, and by the list page
// for an edit it has just queued.

/** Sends the server may refuse before the page stops trying. */
const MAX_REFUSED = 5;

let running: Promise<void> | null = null;
/** Set by a request, so one made during a run starts another. */
let requested = false;

/** Failures in a row: sends that got no answer, and sends refused. */
const failures = { unreachable: 0, refused: 0 };
let retryTimer: ReturnType<typeof setTimeout> | undefined;

const FAILED_NOTIFICATION = "list-sync-failed";

const listeners = new Set<() => void>();

/** Calls `listener` whenever the server may have new data because of a sync. */
export function onListsSynced(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Resolves once no edits are on their way, whether or not they got there, to
 * whether any were.
 */
export async function listSyncSettled() {
  const wasRunning = running !== null;
  await running;
  return wasRunning;
}

/** Sends the queued list edits, trying again later if that fails. */
export function syncLists() {
  failures.unreachable = 0;
  failures.refused = 0;
  request();
}

function request() {
  clearTimeout(retryTimer);
  requested = true;
  running ??= run();
}

async function run() {
  try {
    while (requested) {
      requested = false;
      await syncOnce();
    }
  } catch (error) {
    console.error("Error syncing lists", error);
  } finally {
    running = null;
  }
}

function retryAfter(failed: number) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(
    () => {
      // Otherwise reconnecting starts it again.
      if (navigator.onLine) request();
    },
    Math.min(1_000 * 2 ** (failed - 1), 30_000),
  );
}

async function syncOnce() {
  // Checked before sending, not by it: when another tab or the service worker
  // sends them first, this page still has to show the result.
  if (!navigator.onLine || !(await hasListEdits())) return;

  const { outcome, gone } = await sendListEdits();

  for (const name of gone) {
    toast.error(
      `Couldn't save your changes to ${name} - it's been deleted or is no longer shared with you`,
    );
  }

  if (outcome === "unreachable") {
    retryAfter(++failures.unreachable);
    return;
  }
  failures.unreachable = 0;
  // A request can fail, and say so, without the browser ever going offline.
  dismissNotification(OFFLINE_NOTIFICATION);

  if (outcome === "refused") {
    failures.refused += 1;
    // It may never succeed, so stop in the end. The edits stay queued for the
    // next reconnect, edit or visit.
    if (failures.refused < MAX_REFUSED) retryAfter(failures.refused);
    else {
      toast.error("Couldn't save your changes - they're kept on this device for now", {
        id: FAILED_NOTIFICATION,
      });
    }
  } else {
    failures.refused = 0;
    if (outcome === "done") dismissNotification(FAILED_NOTIFICATION);
  }

  // Signed out too: loading again is what takes the user to sign in.
  for (const listener of listeners) listener();
}
