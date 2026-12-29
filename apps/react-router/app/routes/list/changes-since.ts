import type { ListItemRef } from "~/lib/offline-merge";

/**
 * What a save changed: its `items` compared with the server's rows its page
 * was showing (`seen`). mutate_list then writes only that, so a page that's
 * out of date doesn't put back what others have changed since.
 */
export function changesSince(seen: ListItemRef[], items: ListItemRef[]) {
  const seenValues = new Map(seen.map(({ id, value }) => [id, value]));
  const kept = items.filter(({ id }) => seenValues.has(id));
  const keptIds = new Set(kept.map(({ id }) => id));
  const seenOrder = seen.filter(({ id }) => keptIds.has(id));

  return {
    editedIds: kept.filter(({ id, value }) => seenValues.get(id) !== value).map(({ id }) => id),
    reordered: kept.some(({ id }, index) => id !== seenOrder[index]?.id),
  };
}
