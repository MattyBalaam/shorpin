import { parseSubmission, report } from "@conform-to/react/future";

import { data as withStatus, href } from "react-router";
import { dataWithError } from "remix-toast";
import * as v from "valibot";
import type { Tables } from "@shorpin/database";
import { isAppStyle } from "~/lib/app-style";
import { supabaseContext } from "~/lib/supabase.middleware";
import { requireUser } from "~/lib/supabase.server";
import type { Route } from "./+types/list";
import { changesSince } from "./changes-since";
import { addsNewItem, type Items, sortData, zItems, zList } from "./data";
import { isUnread } from "./unread";

const zMutateListRpcResult = v.union([
  v.object({
    ok: v.literal(true),
    listId: v.pipe(v.string(), v.uuid()),
    hasItemMutation: v.boolean(),
    items: zItems,
  }),
  v.object({
    ok: v.literal(false),
    reason: v.literal("not_found"),
  }),
]);

/**
 * Sends an add that carries a client-generated id (see `newId` in data.ts) as
 * a `newItems`/`newItemIds` entry rather than `new`, so mutate_list uses that
 * id for the row and a replay of the same add is a no-op (migration
 * 20261011000000) instead of a duplicate. No migration needed: `new` stays
 * the fallback for any client that doesn't send an id.
 */
function toIdempotentAdd({
  newId,
  ...payload
}: Omit<v.InferOutput<typeof zList>, "explicitDeletes" | "deletedIds" | "seen">) {
  if (!payload.new || !newId || payload.newItems.length !== payload.newItemIds.length) {
    return payload;
  }
  return {
    ...payload,
    new: "",
    newItems: [...payload.newItems, payload.new],
    newItemIds: [...payload.newItemIds, newId],
  };
}

/**
 * Builds mutate_list's payload. `deletedIds` goes along only for a client
 * that sends explicit deletions (`explicitDeletes`): its presence tells
 * mutate_list to delete just those ids and keep rows the client hasn't seen
 * (migration 20261111000000). Without it, mutate_list infers deletions from
 * whatever `items` omits, which an older client's deletes still rely on.
 *
 * Likewise `editedIds` and `reordered`, worked out from what the page was
 * showing (`seen`), limit mutate_list to what it changed (migration
 * 20261229000000). Without them it writes every row's value and position.
 */
export function toRpcPayload({
  explicitDeletes,
  deletedIds,
  seen,
  ...payload
}: v.InferOutput<typeof zList>) {
  return {
    ...toIdempotentAdd(payload),
    ...(explicitDeletes && { deletedIds }),
    ...(seen && changesSince(seen, payload.items)),
  };
}

// The user's last view comes embedded, rather than as a second query after
// this one: one Supabase round trip fewer on every list load. list_views'
// primary key is (list_id, user_id), so filtered to the user it's at most one
// row.
export const LIST_SELECT =
  "id, name, slug, theme_primary, theme_secondary, theme_style, list_items(*), list_views(viewed_at)";

type ListRow = Pick<
  Tables<"lists">,
  "id" | "name" | "theme_primary" | "theme_secondary" | "theme_style"
> & {
  list_items: Tables<"list_items">[];
  list_views: Pick<Tables<"list_views">, "viewed_at">[];
};

/**
 * What the list page renders from, for a row selected with LIST_SELECT. Shared
 * with the preload (preload.ts), whose copies stand in for this loader's
 * offline. Read-only: recording the view is the loader's job alone.
 */
export function toListLoaderData(list: ListRow, userId: string) {
  const lastViewedAt = list.list_views[0]?.viewed_at ?? 0;

  const active = list.list_items.filter(({ state }) => state === "active");
  const items = active.map((item) => ({
    id: item.id,
    value: item.value,
    state: item.state,
    updatedAt: item.updated_at,
    sortOrder: item.sort_order,
  })) satisfies Items;

  return {
    defaultValue: {
      name: list.name,
      items,
      themePrimary: list.theme_primary ?? undefined,
      themeSecondary: list.theme_secondary ?? undefined,
    },
    listId: list.id,
    // Read by root to style the whole page (see useAppStyleOverride).
    appStyleOverride: isAppStyle(list.theme_style) ? list.theme_style : null,
    newItemIds: active
      .filter((item) => isUnread(item, { userId, lastViewedAt }))
      .map(({ id }) => id),
  };
}

export type ListLoaderData = ReturnType<typeof toListLoaderData>;

export async function loader({ request, params: { list }, context }: Route.LoaderArgs) {
  const supabase = context.get(supabaseContext);
  const user = await requireUser(supabase);

  const { data, error } = await supabase
    .from("lists")
    .select(LIST_SELECT)
    .eq("slug", list)
    .eq("state", "active")
    .eq("list_views.user_id", user.id)
    .order("sort_order", { referencedTable: "list_items", ascending: true })
    .maybeSingle();

  if (error || !data) {
    if (error) console.error("Error loading list:", error);

    // Network/connectivity errors (e.g. Supabase unreachable) should not
    // masquerade as 404s — throw 503 so the client can distinguish them.
    if (error && !error.code && error.message?.includes("fetch")) {
      throw new Response("Service unavailable", { status: 503 });
    }

    throw await dataWithError(
      {
        message: error?.message ?? "List does not exist",
      },
      "List does not exist",
      { status: 404 },
    );
  }

  const referer = request.headers.get("referer");
  const isSameListRevalidation = (() => {
    if (!referer) {
      return false;
    }

    try {
      // Includes the style and bin dialogs, child routes: saving there (an
      // undelete from the bin) isn't a visit.
      const listPath = href("/lists/:list", { list });
      return [
        listPath,
        href("/lists/:list/style", { list }),
        href("/lists/:list/bin", { list }),
      ].includes(new URL(referer).pathname);
    } catch {
      return false;
    }
  })();

  // Record that this user viewed the list on entry, but avoid writing on same-page
  // revalidation after actions (e.g. adding an item), which would clear unread too soon.
  if (!isSameListRevalidation) {
    // One upsert on the (list_id, user_id) key, whether or not there was
    // a view before.
    const { error: viewError } = await supabase
      .from("list_views")
      .upsert(
        { list_id: data.id, user_id: user.id, viewed_at: Date.now() },
        { onConflict: "list_id,user_id" },
      );

    if (viewError) {
      console.error("Error recording list view:", viewError);
      throw viewError;
    }
  }

  return toListLoaderData(data, user.id);
}

export async function action(args: Route.ActionArgs) {
  return saveList(args, { viewed: true });
}

/**
 * Saves a submission of the list form. `viewed` is whether the list was on
 * screen, so that everything in it now counts as read.
 *
 * Failures carry an error status as well as the message: edits sent in the
 * background (queued-edits.client.ts) only see the response, and must stay
 * queued.
 */
export async function saveList(
  { request, params: { list }, context }: Pick<Route.ActionArgs, "request" | "params" | "context">,
  { viewed }: { viewed: boolean },
) {
  const updatedAt = Date.now();

  const formData = await request.formData();

  const submission = parseSubmission(formData);

  const result = v.safeParse(zList, submission.payload);

  if (!result.success) {
    return withStatus(
      {
        lastResult: report(submission, {
          error: {
            issues: result.issues,
          },
        }),
      },
      { status: 400 },
    );
  }

  const supabase = context.get(supabaseContext);
  await requireUser(supabase);

  // mutate_list adds any non-empty `new`, so drop it unless this submission
  // is an add (see addsNewItem). It still goes back in targetValue below, so
  // text typed but not added stays in the box.
  const toAdd = addsNewItem(formData) && Boolean(result.output.new);

  const { data: rpcData, error: rpcError } = await supabase.rpc("mutate_list", {
    p_list_slug: list,
    p_payload: {
      ...toRpcPayload(toAdd ? result.output : { ...result.output, new: undefined }),
      viewed,
    },
    p_mutated_at: updatedAt,
  });

  if (rpcError) {
    console.error("Error mutating list:", rpcError);
    return withStatus(
      {
        lastResult: report(submission, {
          error: {
            issues: [{ message: "Failed to update list. Please try again." }],
          },
        }),
      },
      { status: 500 },
    );
  }

  const rpcResult = v.safeParse(zMutateListRpcResult, rpcData);

  if (!rpcResult.success) {
    console.error("Unexpected mutate_list payload:", rpcData);
    return withStatus(
      {
        lastResult: report(submission, {
          error: {
            issues: [{ message: "Failed to update list. Please try again." }],
          },
        }),
      },
      { status: 500 },
    );
  }

  if (!rpcResult.output.ok) {
    return withStatus(
      {
        lastResult: report(submission, {
          error: {
            issues: [{ message: "List not found" }],
          },
        }),
      },
      { status: 404 },
    );
  }

  const items = sortData(rpcResult.output.items.filter(({ state }) => state === "active")).map(
    ({ id, value }) => ({ id, value }),
  );

  // Broadcast change to other clients (fire-and-forget)
  const clientId = formData.get("clientId");
  const channel = supabase.channel(`list-${rpcResult.output.listId}`);
  void channel.httpSend("changed", { clientId }).finally(() => supabase.removeChannel(channel));

  return {
    // The rows the form now holds (see `seen` in list.tsx).
    items,
    lastResult: report(submission, {
      reset: toAdd,
      targetValue: {
        ...result.output,
        new: toAdd ? "" : (result.output.new ?? ""),
        items,
      },
    }),
  };
}
