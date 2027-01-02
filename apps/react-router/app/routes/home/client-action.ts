import { parseSubmission, report } from "@conform-to/react/future";
import { OFFLINE_NOTIFICATION, toast } from "~/lib/toast";
import * as v from "valibot";

import { serializeDefaultListCookie } from "~/lib/default-list";
import { formDataToPairs } from "~/lib/form-data-codec";
import { isNetworkOrServerError } from "~/lib/network-error";
import {
  dequeueMutations,
  enqueueMutation,
  getHomeSnapshot,
  listQueuedMutations,
  putHomeSnapshot,
} from "~/lib/offline-store.client";
import { resolveSlug, slugify } from "~/lib/slugify";
import { withStaleVersionRetry } from "~/lib/version-guard.client";
import type { Route } from "./+types/home";
import {
  type ListItem,
  REORDER_LISTS_INTENT,
  SET_DEFAULT_LIST_INTENT,
  zCreate,
  zSetDefaultList,
} from "./home.schema";

export async function clientAction({ request, serverAction }: Route.ClientActionArgs) {
  if (!navigator.onLine) return saveOffline(request);

  // From a clone, because serverAction consumes the original body.
  const copy = request.clone();
  try {
    return await withStaleVersionRetry(serverAction);
  } catch (error) {
    // navigator.onLine lags a dropped connection by seconds on mobile. Safe
    // even if the server did get the request and only its response was lost: a
    // new list carries its id, and the other two end up the same if repeated.
    if (!isNetworkOrServerError(error)) throw error;
    return saveOffline(copy);
  }
}

async function saveOffline(request: Request) {
  const formData = await request.formData();

  if (formData.get("intent") === SET_DEFAULT_LIST_INTENT) {
    // Nothing to queue: the cookie is device-local state, so write it
    // directly. The next online launch re-issues it server-side.
    const result = v.safeParse(zSetDefaultList, Object.fromEntries(formData));
    if (result.success) {
      document.cookie = await serializeDefaultListCookie(result.output["list-id"] || null);
    }
    return null;
  }

  if (formData.get("intent") === REORDER_LISTS_INTENT) {
    const orderedIds = formData.getAll("list-order").map(String);
    const cached = await getHomeSnapshot<ListItem>();

    if (cached) {
      const byId = new Map(cached.lists.map((list) => [list.id, list]));
      const reordered = orderedIds
        .map((id) => byId.get(id))
        .filter((list): list is ListItem => Boolean(list));
      await putHomeSnapshot({ ...cached, lists: reordered });
    }

    // Only the latest reorder matters: home.server.ts's reorder branch
    // updates each row's sort_order independently (no diff against a
    // submitted array like list.tsx's mutate_list), so it structurally
    // can't resurrect or delete anything — last-write-wins is correct here,
    // not just simpler. Collapse the queue to the latest attempt.
    const queued = await listQueuedMutations("home");
    const priorReorders = queued.filter((entry) => entry.kind === "reorder-lists");
    if (priorReorders.length > 0) {
      await dequeueMutations(priorReorders.map((entry) => entry.seq));
    }

    await enqueueMutation({
      route: request.url,
      routeKey: "home",
      kind: "reorder-lists",
      fields: formDataToPairs(formData),
      clientId: "",
    });

    return null;
  }

  const submission = parseSubmission(formData);
  const result = v.safeParse(zCreate, submission.payload);

  if (!result.success) {
    return report(submission, { error: { issues: result.issues } });
  }

  const { "new-list": listName, newListId } = result.output;
  const cached = await getHomeSnapshot<ListItem>();
  const existingSlugs = (cached?.lists ?? []).map((list) => list.slug);
  const slug = resolveSlug(slugify(listName), existingSlugs);

  const pendingList: ListItem = {
    id: newListId ?? crypto.randomUUID(),
    name: listName,
    slug,
    user_id: cached?.userId ?? "",
    unreadCount: 0,
    totalCount: 0,
    pending: true,
  };

  if (cached) {
    await putHomeSnapshot({ ...cached, lists: [pendingList, ...cached.lists] });
  }

  // Creation is append-only and slugs are de-duplicated server-side, so
  // (unlike list-item mutations) queued creates can just replay verbatim in
  // order — no rebase needed. Each carries the new list's id, so one sent
  // twice still creates one list.
  await enqueueMutation({
    route: request.url,
    routeKey: "home",
    kind: "create-list",
    fields: formDataToPairs(formData),
    clientId: "",
  });

  toast.info("You're offline - list will be created when back online", {
    id: OFFLINE_NOTIFICATION,
  });

  // The online action redirects into the new list once the server confirms
  // a real slug. Offline there's nothing to redirect into yet, so stay on
  // `/` (the pending row above stands in) and reset the form for reuse.
  return report(submission, { reset: true });
}
