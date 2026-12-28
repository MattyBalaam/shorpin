import React, { useEffectEvent } from "react";
import { href, redirect, useRevalidator } from "react-router";

import { isLaunchUrl, LAUNCH_PARAM, readDefaultListId } from "~/lib/default-list";
import { isNetworkOrServerError } from "~/lib/network-error";
import { consumeStandaloneLaunch } from "~/lib/standalone-launch.client";

import {
  getHomeSnapshot,
  type HomeSnapshot,
  listQueuedMutations,
  putHomeSnapshot,
} from "~/lib/offline-store.client";
import { forgetViewed, isListShown, openingAnswered, viewedLists } from "../list/opening.client";
import type { Route } from "./+types/home";
import { type ListItem } from "./home.schema";

async function snapshotToLoaderData(request: Request, snapshot: HomeSnapshot<ListItem>) {
  const defaultListId = await readDefaultListId(document.cookie);

  // Offline mirror of home.server.ts's launchRedirect: the service worker
  // serves the cached `/` HTML for `/?launch`, so the server never got to
  // redirect. The cookie refresh waits for the next online launch.
  if (isLaunchUrl(new URL(request.url))) {
    const list = snapshot.lists.find(({ id, pending }) => id === defaultListId && !pending);
    throw redirect(list ? href("/lists/:list", { list: list.slug }) : href("/"));
  }

  return {
    userId: snapshot.userId,
    defaultListId,
    lists: Promise.resolve(snapshot.lists),
    updatedKey: Promise.resolve(snapshot.updatedKey),
    waitlistCount: Promise.resolve(snapshot.waitlistCount),
    revalidatePromise: Promise.resolve("up-to-date" as const),
  } as const;
}

// Whether home's data matches the server's: "stale" once newer data has been
// saved, "saved" when the server hasn't been asked yet. Both load again.
type Freshness = "up-to-date" | "stale" | "saved";

/** The saved lists, without the unread counts of those opened since. */
function withoutViewed(lists: ListItem[], viewed: ReadonlySet<string>) {
  return lists.map((list) => (viewed.has(list.slug) ? { ...list, unreadCount: 0 } : list));
}

// clientLoader - returns cached instantly, fetches fresh in background
export async function clientLoader({ request, serverLoader }: Route.ClientLoaderArgs) {
  // Installed-app launch that didn't arrive via start_url (iOS): hand over
  // to the `/?launch` path below/in home.server.ts, which resolves the
  // starred list online or offline. Checked before any await so it's
  // consumed by this document's first home load.
  const url = new URL(request.url);
  if (
    !isLaunchUrl(url) &&
    consumeStandaloneLaunch(url) &&
    (await readDefaultListId(document.cookie))
  ) {
    throw redirect(`${href("/")}?${LAUNCH_PARAM}`);
  }

  const cached = await getHomeSnapshot<ListItem>();

  if (!navigator.onLine && cached) {
    return snapshotToLoaderData(request, cached);
  }

  const viewed = viewedLists();

  // Back from a list: the saved copy at once, then Revalidator loads the
  // server's. Only from a list page, which can't have changed the lists
  // themselves, only how many items they have (put right by that load). Arriving from anywhere else can follow a change (deleting a
  // list, signing in), so the saved copy may be wrong and home waits.
  if (cached && isListShown() && !isLaunchUrl(url)) {
    return {
      ...(await snapshotToLoaderData(request, {
        ...cached,
        lists: withoutViewed(cached.lists, viewed),
      })),
      revalidatePromise: Promise.resolve<Freshness>("saved"),
    };
  }

  try {
    await openingAnswered();
    const serverData = await serverLoader();

    return {
      ...serverData,
      lists:
        cached && cached.lists.length > 0
          ? Promise.resolve(withoutViewed(cached.lists, viewed))
          : serverData.lists,
      revalidatePromise: (async (): Promise<Freshness> => {
        const freshLists = await serverData.lists;
        const freshKey = await serverData.updatedKey;
        const freshWaitlistCount = await serverData.waitlistCount;

        // An offline create/reorder hasn't synced yet — don't clobber the
        // locally-pending state with server truth until it has (mirrors
        // list.tsx's reconcileListSnapshot).
        const queued = await listQueuedMutations("home");
        if (queued.length > 0) {
          return "up-to-date" as const;
        }

        // Cache is stale if server has different data
        if (!cached || freshKey !== cached.updatedKey) {
          await putHomeSnapshot<ListItem>({
            id: "home",
            userId: serverData.userId,
            updatedKey: freshKey,
            lists: freshLists,
            waitlistCount: freshWaitlistCount ?? 0,
            cachedAt: Date.now(),
          });
          forgetViewed(viewed);
          return "stale" as const;
        }

        forgetViewed(viewed);
        return "up-to-date" as const;
      })(),
    } as const;
  } catch (error) {
    console.error("Error in home clientLoader", error);

    if (isNetworkOrServerError(error) && cached) {
      return snapshotToLoaderData(request, cached);
    }
    throw error;
  }
}

clientLoader.hydrate = true;

export const Revalidator = ({ data }: { data: Promise<Freshness> }) => {
  const revalidator = useRevalidator();

  const handleRevalidate = useEffectEvent(() => {
    revalidator.revalidate();
  });

  const state = React.use(data);

  React.useEffect(() => {
    if (state !== "up-to-date") {
      handleRevalidate();
    }
  }, [state]);

  return null;
};
