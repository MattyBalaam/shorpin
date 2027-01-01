import { pairsToFormData } from "~/lib/form-data-codec";
import { isSuccessfulReplay } from "~/lib/mutation-replay";
import { type ListItemRef, rebaseListItems, toItemRefs } from "~/lib/offline-merge";
import {
  confirmListEdits,
  discardListEdits,
  getListEdits,
  listQueuedMutations,
  type QueuedMutation,
  slugOfRouteKey,
} from "~/lib/offline-store.client";
import type { ListLoaderData } from "./list.server";
import type { PreloadedList } from "./preload";
import { rebaseSubmission } from "./rebase-submission";

// List edits waiting to be sent: showing them, and sending them. Runs in the
// service worker as well as the page, so no React, React Router or DOM here.

/** A request that hangs would hold the lock, and so every tab's edits. */
const TIMEOUT_MS = 30_000;

type Colours = { themePrimary: string; themeSecondary: string };

/** The last colours queued, if any: only edits that changed them carry them. */
function queuedColours(queued: QueuedMutation[]): Colours | undefined {
  for (const { fields } of queued.toReversed()) {
    const formData = pairsToFormData(fields);
    const themePrimary = formData.get("themePrimary");
    const themeSecondary = formData.get("themeSecondary");
    if (typeof themePrimary !== "string" || typeof themeSecondary !== "string") continue;
    if (themePrimary && themeSecondary) return { themePrimary, themeSecondary };
  }
}

function withChanges(
  data: ListLoaderData,
  items: ListItemRef[],
  colours: Colours | undefined,
): ListLoaderData {
  const { defaultValue } = data;
  const itemsById = new Map(defaultValue.items.map((item) => [item.id, item]));
  return {
    ...data,
    defaultValue: {
      ...defaultValue,
      ...colours,
      items: items.map(({ id, value }, sortOrder) => ({
        ...(itemsById.get(id) ?? { state: "active" as const, updatedAt: Date.now() }),
        id,
        value,
        sortOrder,
      })),
    },
  };
}

/** `data` as it will be once the edits still queued have been sent. */
export async function withQueuedEdits(slug: string, data: ListLoaderData) {
  const { snapshot, queued } = await getListEdits<ListLoaderData>(slug);
  if (!snapshot || queued.length === 0) return data;
  const { baseline, desired } = snapshot;
  const fresh = toItemRefs(data.defaultValue.items);
  return withChanges(data, rebaseListItems({ baseline, desired, fresh }), queuedColours(queued));
}

/** The lists with edits queued. */
async function listsWithEdits() {
  const slugs = (await listQueuedMutations()).map(({ routeKey }) => slugOfRouteKey(routeKey));
  return new Set(slugs.filter((slug) => slug !== null));
}

export async function hasListEdits() {
  return (await listsWithEdits()).size > 0;
}

/**
 * - `unreachable`: no answer, or not from the app; worth trying again.
 * - `refused`: the server answered, but wouldn't save at least one list.
 * - `signed-out`: nothing can be sent until the user signs in.
 */
type Outcome = "done" | "unreachable" | "refused" | "signed-out";

/** Every list as the server has it now, without recording a view. */
async function fetchLists(): Promise<PreloadedList[] | "unreachable" | "signed-out"> {
  const response = await fetch("/preload-lists", {
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.type === "opaqueredirect") return "signed-out";
  return response.ok ? ((await response.json()) as PreloadedList[]) : "unreachable";
}

async function sendEdits(
  slug: string,
  lists: PreloadedList[],
): Promise<"sent" | "gone" | Exclude<Outcome, "done">> {
  const { snapshot, queued } = await getListEdits<ListLoaderData>(slug);
  const latest = queued.at(-1);
  if (!latest) return "sent";
  if (!snapshot) return "refused";

  // By id: renaming a list elsewhere may have changed its address. One that
  // isn't there is sent all the same, for the server to say if it's gone.
  const list = lists.find(({ data }) => data.listId === snapshot.listId) ?? {
    slug,
    data: snapshot.serverData,
  };
  const { baseline, desired } = snapshot;
  const colours = queuedColours(queued);

  const body = pairsToFormData(latest.fields);
  const items = rebaseSubmission(body, {
    baseline,
    desired,
    fresh: toItemRefs(list.data.defaultValue.items),
  });
  body.delete("themePrimary");
  body.delete("themeSecondary");
  for (const [name, value] of Object.entries(colours ?? {})) body.set(name, value);

  const response = await fetch(`/lists/${encodeURIComponent(list.slug)}/edits`, {
    method: "POST",
    body,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status === 404) {
    await discardListEdits(slug);
    return "gone";
  }
  // From a proxy, or the app when it can't reach Supabase.
  if ([502, 503, 504].includes(response.status)) return "unreachable";
  if (!response.ok) return "refused";
  if (!isSuccessfulReplay(response)) return "signed-out";

  await confirmListEdits(slug, {
    seqs: queued.map(({ seq }) => seq),
    sent: desired,
    saved: items,
    serverData: withChanges(list.data, items, colours),
  });
  return "sent";
}

/**
 * Sends every list's queued edits, each list's as one save rebased onto what
 * the server has now (see rebaseSubmission). Edits it can't send stay queued,
 * except those to a list that's gone, whose names are returned in `gone`.
 *
 * Every open tab and the service worker may try this, so only one runs at a
 * time, and each reads the queue once it's its turn.
 */
export function sendListEdits(): Promise<{ outcome: Outcome; gone: string[] }> {
  return navigator.locks.request("shorpin-list-edits", async () => {
    const gone: string[] = [];
    const refused = new Set<string>();

    try {
      // Again until none are left: more can be queued while a request is out,
      // and other members may have changed the lists since the last one.
      while (true) {
        const slugs = [...(await listsWithEdits())].filter((slug) => !refused.has(slug));
        if (slugs.length === 0) return { outcome: refused.size > 0 ? "refused" : "done", gone };

        const lists = await fetchLists();
        if (typeof lists === "string") return { outcome: lists, gone };

        for (const slug of slugs) {
          const { snapshot } = await getListEdits<ListLoaderData>(slug);
          const result = await sendEdits(slug, lists);
          if (result === "gone") gone.push(snapshot?.serverData.defaultValue.name ?? slug);
          else if (result === "refused") refused.add(slug);
          else if (result !== "sent") return { outcome: result, gone };
        }
      }
    } catch (error) {
      console.warn("Couldn't send list edits", error);
      return { outcome: "unreachable", gone };
    }
  });
}
