import { pairsToFormData } from "./form-data-codec";
import { isSuccessfulReplay } from "./mutation-replay";
import { dequeueMutations, listQueuedMutations } from "./offline-store.client";

/**
 * Sends the lists created and reordered offline, in order. Resolves to whether
 * the server has them all; the rest stay queued for the next attempt.
 *
 * Every open tab and the service worker try this on reconnecting, so only one
 * runs at a time, and each reads the queue once it's its turn.
 *
 * They're sent as they were made, with none of the rebasing list edits need:
 * a new list carries its id, so sending it again creates nothing, and a
 * reorder sets each list's position whatever it was before.
 */
export function sendHomeQueue(): Promise<boolean> {
  return navigator.locks.request("shorpin-home-queue", async () => {
    for (const { seq, route, fields } of await listQueuedMutations("home")) {
      try {
        const response = await fetch(route, { method: "POST", body: pairsToFormData(fields) });
        if (!isSuccessfulReplay(response)) return false;
      } catch {
        return false;
      }
      await dequeueMutations([seq]);
    }
    return true;
  });
}
