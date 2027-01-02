import type { Tables } from "@shorpin/database";

/**
 * Whether an item's text is news to the user. Their own changes never are,
 * even those saved without viewing the list (edits made offline).
 */
export function isUnread(
  item: Pick<Tables<"list_items">, "updated_at" | "updated_by">,
  { userId, lastViewedAt }: { userId: string; lastViewedAt: number },
) {
  return item.updated_at > lastViewedAt && item.updated_by !== userId;
}
