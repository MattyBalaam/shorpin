import type { Route } from "./+types/edits";
import { action as saveList } from "./list.server";

/**
 * Saves edits that were queued first (see queued-edits.client.ts), exactly as
 * the list page's own action would. Its own route because that one, sent a
 * plain fetch(), answers with the page: rendered for nothing, counted as a
 * view, and with its notifications shown on whichever page is open.
 */
export async function action({ request, params, context }: Route.ActionArgs) {
  const result = await saveList({ request, params, context } as Parameters<typeof saveList>[0]);
  return new Response(null, { status: "init" in result ? (result.init?.status ?? 200) : 204 });
}
