import * as v from "valibot";

import { ListItem as ListItemDB } from "~/lib/supabase.middleware";

export const zCreate = v.object({
  "new-list": v.pipe(v.string(), v.minLength(1, "List name is required")),
  // The new list's id, made by the browser, so a request sent twice (its
  // response was lost, or it was queued too) creates one list.
  newListId: v.optional(v.pipe(v.string(), v.uuid())),
});

export const REORDER_LISTS_INTENT = "reorder-lists";

export const zReorderLists = v.object({
  intent: v.literal(REORDER_LISTS_INTENT),
  "list-order": v.array(v.pipe(v.string(), v.uuid())),
});

export const SET_DEFAULT_LIST_INTENT = "set-default-list";

export const zSetDefaultList = v.object({
  intent: v.literal(SET_DEFAULT_LIST_INTENT),
  // Empty string clears the default.
  "list-id": v.union([v.literal(""), v.pipe(v.string(), v.uuid())]),
});

export type ListItem = Pick<ListItemDB, "id" | "name" | "slug" | "user_id"> & {
  unreadCount: number;
  totalCount: number;
  /** Client-only: created offline, not yet confirmed by the server. */
  pending?: boolean;
};
