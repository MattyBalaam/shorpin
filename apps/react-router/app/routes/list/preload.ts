import { supabaseContext } from "~/lib/supabase.middleware";
import { requireUser } from "~/lib/supabase.server";
import type { Route } from "./+types/preload";
import { LIST_SELECT, type ListLoaderData, toListLoaderData } from "./list.server";

export interface PreloadedList {
  slug: string;
  data: ListLoaderData;
}

/**
 * Every list the user can open, as the list route's loader would return it,
 * for home to save for offline use (see home/preload-lists.client.ts). Unlike
 * that loader it never records a view: the user hasn't opened anything, so
 * their unread counts and "new" markers must stay as they are.
 */
export async function loader({ context }: Route.LoaderArgs) {
  const supabase = context.get(supabaseContext);
  const user = await requireUser(supabase);

  const { data, error } = await supabase
    .from("lists")
    .select(LIST_SELECT)
    .eq("state", "active")
    .eq("list_items.state", "active")
    .eq("list_views.user_id", user.id)
    .order("sort_order", { referencedTable: "list_items", ascending: true });

  if (error) {
    console.error("Error preloading lists:", error);
    throw new Response("Service unavailable", { status: 503 });
  }

  return Response.json(
    data.map((list) => ({
      slug: list.slug,
      data: toListLoaderData(list, user.id),
    })) satisfies PreloadedList[],
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
