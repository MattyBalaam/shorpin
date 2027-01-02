import type { RealtimeChannel } from "@supabase/realtime-js";
import { realtimeClient } from "./supabase.client";

// The channel each list's changes are announced on, shared by everything in
// the page that wants them. RealtimeClient keeps one channel per topic and
// returns it even while it's being left, so home closing a list's channel just
// as that list opens would leave the list without one.

export interface ListChange {
  /** The tab that made the change (see `clientId` in list.tsx). */
  clientId?: string | null;
}

interface Listener {
  onChanged: (change: ListChange) => void;
  /** Changes are announced from here on. Earlier ones may have been missed. */
  onJoined: () => void;
}

interface SharedChannel {
  listeners: Set<Listener>;
  /** Null while there isn't one, or the last one is closing. */
  channel: RealtimeChannel | null;
  isClosing: boolean;
  isJoined: boolean;
  closeTimer?: ReturnType<typeof setTimeout>;
}

/** Long enough for the next page to take a channel over. */
const LINGER_MS = 2_000;

const sharedChannels = new Map<string, SharedChannel>();

function open(listId: string, shared: SharedChannel) {
  shared.channel = realtimeClient
    .channel(`list-${listId}`)
    .on("broadcast", { event: "changed" }, ({ payload }) => {
      for (const { onChanged } of shared.listeners) onChanged(payload);
    })
    // SUBSCRIBED comes again each time it rejoins after a dropped connection.
    .subscribe((status) => {
      shared.isJoined = status === "SUBSCRIBED";
      // By the server, and it won't rejoin: the next page to want it opens another.
      if (status === "CLOSED" && !shared.isClosing) shared.channel = null;
      if (!shared.isJoined) return;
      for (const { onJoined } of shared.listeners) onJoined();
    });
}

async function close(listId: string, shared: SharedChannel) {
  const { channel } = shared;
  if (!channel) return;
  shared.channel = null;
  shared.isJoined = false;
  shared.isClosing = true;
  await realtimeClient.removeChannel(channel);
  shared.isClosing = false;
  // Wanted again while it was closing.
  if (shared.listeners.size > 0) open(listId, shared);
  else sharedChannels.delete(listId);
}

/** Listens for changes to a list, until the returned function is called. */
export function watchList(listId: string, listener: Listener) {
  const watched = sharedChannels.get(listId) ?? {
    listeners: new Set(),
    channel: null,
    isClosing: false,
    isJoined: false,
  };
  sharedChannels.set(listId, watched);
  clearTimeout(watched.closeTimer);
  watched.listeners.add(listener);

  if (watched.isJoined) listener.onJoined();
  else if (!watched.channel && !watched.isClosing) open(listId, watched);

  return () => {
    watched.listeners.delete(listener);
    if (watched.listeners.size > 0) return;
    clearTimeout(watched.closeTimer);
    watched.closeTimer = setTimeout(() => {
      if (watched.listeners.size === 0) void close(listId, watched);
    }, LINGER_MS);
  };
}
