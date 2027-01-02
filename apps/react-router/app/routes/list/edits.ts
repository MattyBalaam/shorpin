import type { Route } from "./+types/edits";
import { saveList } from "./list.server";

/**
 * Saves edits that were queued first (see queued-edits.client.ts), as the list
 * page's own action would, but without counting as a view: they're sent from
 * any page. Its own route because that one, sent a plain fetch(), answers with
 * the page: rendered for nothing, and with its notifications shown on
 * whichever page is open.
 */
export async function action(args: Route.ActionArgs) {
  const result = await saveList(args, { viewed: false });
  return new Response(null, { status: "init" in result ? (result.init?.status ?? 200) : 204 });
}
