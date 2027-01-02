import { HttpResponse, http } from "msw/http";
import { lists, listItems, listMembers, listViews, users } from "../../../db.ts";
import { emailFromRequest } from "../../auth-token.ts";
import { mockDelay } from "../../../delay.ts";

// Per-test users are `<role>-<uuid>@test.com`; the uuid identifies the tenant.
function tenantOf(email: string) {
  return email.replace(/^[^-]+-/, "");
}

export const handlers = [
  http.get("*/rest/v1/lists", async ({ request }) => {
    await mockDelay(request);
    const url = new URL(request.url);
    const email = emailFromRequest(request);
    const user = email ? users.findFirst((q) => q.where({ email })) : null;
    if (!user) return HttpResponse.json([], { status: 401 });

    const slugParam = url.searchParams.get("slug");

    if (slugParam?.startsWith("like.")) {
      // Mirrors RLS: owned + member lists, in any state unless filtered.
      const prefix = slugParam.slice(5).replace(/%$/, "");
      const stateParam = url.searchParams.get("state");
      const memberships = listMembers.findMany((q) => q.where({ user_id: user.id }));
      const memberListIds = new Set(memberships.map((m) => m.list_id));
      const matching = lists
        .findMany((q) => q.where({ slug: (s: string) => s.startsWith(prefix) }))
        .filter((l) => l.user_id === user.id || memberListIds.has(l.id))
        .filter((l) => !stateParam?.startsWith("eq.") || l.state === stateParam.slice(3));
      return HttpResponse.json(matching.map((l) => ({ slug: l.slug })));
    }

    // A list by id: home's launch redirect (the starred list), and its create
    // action, which also looks for deleted ones.
    const idParam = url.searchParams.get("id");
    if (idParam?.startsWith("eq.")) {
      const id = idParam.slice(3);
      const stateParam = url.searchParams.get("state");
      const memberships = listMembers.findMany((q) => q.where({ user_id: user.id }));
      const memberListIds = new Set(memberships.map((m) => m.list_id));
      const matching = lists
        .findMany((q) => q.where({ id }))
        .filter((l) => l.user_id === user.id || memberListIds.has(l.id))
        .filter((l) => !stateParam?.startsWith("eq.") || l.state === stateParam.slice(3));
      return HttpResponse.json(matching.map((l) => ({ slug: l.slug, state: l.state })));
    }

    if (slugParam?.startsWith("eq.")) {
      const slug = slugParam.slice(3);
      if (!user) return HttpResponse.json(null, { status: 401 });

      const memberships = listMembers.findMany((q) => q.where({ user_id: user.id }));
      const memberListIds = new Set(memberships.map((m) => m.list_id));
      const list =
        lists
          .findMany((q) => q.where({ slug, state: "active" }))
          .find((l) => l.user_id === user.id || memberListIds.has(l.id)) ?? null;
      if (!list) return HttpResponse.json(null, { status: 406 });

      const items = listItems
        .findMany((q) => q.where({ list_id: list.id }))
        .sort((a, b) => a.sort_order - b.sort_order);

      // `list_views(viewed_at)`, embedded and filtered to the user, as the
      // list page selects it (getList).
      const views = listViews
        .findMany((q) => q.where({ list_id: list.id, user_id: user.id }))
        .map((v) => ({ viewed_at: v.viewed_at }));

      return HttpResponse.json({ ...list, list_items: items, list_views: views });
    }

    const ownedLists = lists.findMany((q) => q.where({ user_id: user.id, state: "active" }));
    const memberships = listMembers.findMany((q) => q.where({ user_id: user.id }));
    const memberListIds = new Set(memberships.map((m) => m.list_id));
    const sharedLists = lists
      .findMany((q) => q.where({ state: "active" }))
      .filter((l) => memberListIds.has(l.id) && l.user_id !== user.id);

    const allLists = [...ownedLists, ...sharedLists];
    const order = url.searchParams.get("order") ?? "";

    if (order.includes("sort_order.asc")) {
      allLists.sort((a, b) => a.sort_order - b.sort_order);
    } else if (order.includes("created_at.desc")) {
      allLists.sort((a, b) => b.created_at.localeCompare(a.created_at));
    }

    const selectParam = url.searchParams.get("select") ?? "";
    if (!selectParam.includes("list_items")) {
      return HttpResponse.json(allLists);
    }

    // The background preload: every list as the list page selects it.
    if (selectParam.includes("list_views")) {
      return HttpResponse.json(
        allLists.map((l) => ({
          ...l,
          list_items: listItems
            .findMany((q) => q.where({ list_id: l.id, state: "active" }))
            .sort((a, b) => a.sort_order - b.sort_order),
          list_views: listViews
            .findMany((q) => q.where({ list_id: l.id, user_id: user.id }))
            .map((v) => ({ viewed_at: v.viewed_at })),
        })),
      );
    }

    return HttpResponse.json(
      allLists.map((l) => ({
        ...l,
        list_items: listItems
          .findMany((q) => q.where({ list_id: l.id }))
          .map((item) => ({
            updated_at: item.updated_at,
            updated_by: item.updated_by ?? null,
            state: item.state,
          })),
      })),
    );
  }),

  http.post("*/rest/v1/lists", async ({ request }) => {
    await mockDelay(request);
    const body = (await request.json()) as {
      id?: string;
      name: string;
      slug: string;
      user_id: string;
      sort_order?: number;
    };

    if (body.name === "__fail__") {
      return HttpResponse.json(
        { code: "PGRST000", message: "Simulated DB error" },
        { status: 500 },
      );
    }

    if (body.id && lists.findFirst((q) => q.where({ id: body.id }))) {
      return HttpResponse.json(
        {
          code: "23505",
          message: 'duplicate key value violates unique constraint "lists_pkey"',
        },
        { status: 409 },
      );
    }

    // `lists.slug` is globally unique in Postgres. Test tenants share seeded
    // slugs, so enforce it among users of the same tenant (email suffix).
    const owner = users.findFirst((q) => q.where({ id: body.user_id }));
    const tenant = owner ? tenantOf(owner.email) : null;
    const slugTaken = lists
      .findMany((q) => q.where({ slug: body.slug }))
      .some((l) => {
        const listOwner = users.findFirst((q) => q.where({ id: l.user_id }));
        return listOwner && tenantOf(listOwner.email) === tenant;
      });
    if (slugTaken) {
      return HttpResponse.json(
        {
          code: "23505",
          message: 'duplicate key value violates unique constraint "lists_slug_key"',
        },
        { status: 409 },
      );
    }

    const now = Date.now();
    const list = await lists.create({
      id: body.id ?? crypto.randomUUID(),
      name: body.name,
      slug: body.slug,
      sort_order:
        body.sort_order ??
        (() => {
          const existing = lists.findMany((q) =>
            q.where({ user_id: body.user_id, state: "active" }),
          );
          return Math.max(-1, ...existing.map((item) => item.sort_order)) + 1;
        })(),
      state: "active",
      user_id: body.user_id,
      created_at: new Date(now).toISOString(),
      updated_at: now,
    });
    return HttpResponse.json(list, { status: 201 });
  }),

  http.patch("*/rest/v1/lists", async ({ request }) => {
    await mockDelay(request);
    const url = new URL(request.url);
    const body = (await request.json()) as {
      state?: string;
      sort_order?: number;
      updated_at?: number;
      theme_style?: string | null;
    };
    const idParam = url.searchParams.get("id")?.replace("eq.", "");
    const slugParam = url.searchParams.get("slug")?.replace("eq.", "");
    const email = emailFromRequest(request);
    const user = email ? users.findFirst((q) => q.where({ email })) : null;
    if (slugParam && body.state && user) {
      const state = body.state as "active" | "deleted";
      const list = lists.findFirst((q) => q.where({ slug: slugParam, user_id: user.id }));
      if (list) {
        await lists.update((q) => q.where({ id: list.id }), {
          data(draft) {
            draft.state = state;
          },
        });
      }
    }

    // Mirrors the "members can update accessible lists" RLS policy.
    if (slugParam && body.theme_style !== undefined && user) {
      // Slugs repeat across test tenants, so only look among accessible lists.
      const list = lists
        .findMany((q) => q.where({ slug: slugParam }))
        .find(
          ({ id, user_id }) =>
            user_id === user.id ||
            listMembers.findFirst((q) => q.where({ list_id: id, user_id: user.id })),
        );
      if (list) {
        await lists.update((q) => q.where({ id: list.id }), {
          data(draft) {
            draft.theme_style = body.theme_style;
          },
        });
      }
    }

    if (idParam && user) {
      const list = lists.findFirst((q) =>
        q.where({ id: idParam, user_id: user.id, state: "active" }),
      );
      if (list) {
        const now = Date.now();
        await lists.update((q) => q.where({ id: list.id }), {
          data(draft) {
            if (body.sort_order !== undefined) {
              draft.sort_order = body.sort_order;
            }
            draft.updated_at = now;
          },
        });
      }
    }

    return HttpResponse.json([]);
  }),
];
