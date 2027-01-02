import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createDatabase, type Database, seedSharedList } from "./database.ts";

interface Item {
  id: string;
  value: string;
}

let database: Database;
beforeAll(async () => {
  database = await createDatabase();
});
afterAll(() => database.close());

/** A shared list that the member has seen all of. */
async function setup(values: string[]) {
  const { owner, member, listId, slug, items } = await seedSharedList(database, values);
  await database.queryAs(member, "INSERT INTO list_views VALUES ($1, auth.uid(), 2000)", [listId]);

  let now = 3_000;

  return {
    owner,
    member,
    items,
    /** Saves the list as a page does: every row it has, and what it did. */
    async save(user: string, rows: Item[], changes: object = {}) {
      now += 1_000;
      const [{ result }] = await database.queryAs<{ result: { ok: boolean } }>(
        user,
        "SELECT mutate_list($1, $2, $3) AS result",
        [slug, JSON.stringify({ items: rows, deletedIds: [], ...changes }), now],
      );
      expect(result.ok).toBe(true);
    },
    async values() {
      const rows = await database.query<Item>(
        "SELECT value FROM list_items WHERE list_id = $1 AND state = 'active' ORDER BY sort_order",
        [listId],
      );
      return rows.map(({ value }) => value);
    },
    /** The items home counts as unread for the member. */
    async unread() {
      const rows = await database.query<Item>(
        `SELECT value FROM list_items
         WHERE list_id = $1 AND state = 'active' AND updated_by IS DISTINCT FROM $2::text
           AND updated_at > (
           SELECT viewed_at FROM list_views WHERE list_id = $1 AND user_id = $2::uuid
         )`,
        [listId, member],
      );
      return rows.map(({ value }) => value);
    },
    async listUpdatedAt() {
      const [row] = await database.query<{ updated_at: number }>(
        "SELECT updated_at FROM lists WHERE id = $1",
        [listId],
      );
      return Number(row.updated_at);
    },
  };
}

const add = (value: string) => ({ newItems: [value], newItemIds: [crypto.randomUUID()] });

const edit = (rows: Item[], id: string, value: string) =>
  rows.map((row) => (row.id === id ? { id, value } : row));

describe("what other members see as unread", () => {
  test("deleting an item leaves the rest read", async () => {
    const list = await setup(["Milk", "Bread", "Eggs"]);
    const [milk, ...rest] = list.items;
    await list.save(list.owner, rest, { deletedIds: [milk.id] });
    expect(await list.values()).toEqual(["Bread", "Eggs"]);
    expect(await list.unread()).toEqual([]);
  });

  test("moving an item leaves every item read", async () => {
    const list = await setup(["Milk", "Bread", "Eggs"]);
    const [milk, bread, eggs] = list.items;
    await list.save(list.owner, [eggs, milk, bread]);
    expect(await list.values()).toEqual(["Eggs", "Milk", "Bread"]);
    expect(await list.unread()).toEqual([]);
  });

  test("an edited item and an added one are unread", async () => {
    const list = await setup(["Milk", "Bread"]);
    const rows = edit(list.items, list.items[0].id, "Oat milk");
    await list.save(list.owner, rows, add("Tea"));
    expect(await list.unread()).toEqual(["Oat milk", "Tea"]);
  });
});

describe("a member's own save", () => {
  /** The owner adds Tea, then the member, who hasn't seen it, saves. */
  async function saveAsMember(changes: object) {
    const list = await setup(["Milk", "Bread"]);
    await list.save(list.owner, list.items, add("Tea"));
    const rows = edit(list.items, list.items[0].id, "Oat milk");
    await list.save(list.member, rows, {
      ...add("Jam"),
      editedIds: [list.items[0].id],
      reordered: false,
      ...changes,
    });
    expect(await list.values()).toEqual(["Oat milk", "Bread", "Tea", "Jam"]);
    return list;
  }

  test("counts as viewing the list", async () => {
    expect(await (await saveAsMember({})).unread()).toEqual([]);
  });

  test("with viewed: false, leaves only what others changed unread", async () => {
    expect(await (await saveAsMember({ viewed: false })).unread()).toEqual(["Tea"]);
  });

  test("is unread to others even if they changed the item before", async () => {
    const list = await setup(["Milk"]);
    const [{ id }] = list.items;
    await list.save(list.member, [{ id, value: "Oat milk" }]);
    await list.save(list.owner, [{ id, value: "Soy milk" }]);
    expect(await list.unread()).toEqual(["Soy milk"]);
  });
});

describe("lists.updated_at, which tells home its saved copy is stale", () => {
  test.each<[string, (rows: Item[]) => { rows: Item[]; changes?: object }]>([
    ["an add", (rows) => ({ rows, changes: add("Tea") })],
    ["an edit", (rows) => ({ rows: edit(rows, rows[0].id, "Oat milk") })],
    ["a move", (rows) => ({ rows: rows.toReversed() })],
    ["a delete", ([first, ...rest]) => ({ rows: rest, changes: { deletedIds: [first.id] } })],
  ])("changes on %s, by the owner or a member", async (_, change) => {
    for (const user of ["owner", "member"] as const) {
      const list = await setup(["Milk", "Bread"]);
      const before = await list.listUpdatedAt();
      const { rows, changes } = change(list.items);
      await list.save(list[user], rows, changes);
      expect(await list.listUpdatedAt()).toBeGreaterThan(before);
    }
  });

  test("changes even if the app server's clock is behind", async () => {
    const list = await setup(["Milk", "Bread"]);
    await database.query("UPDATE lists SET updated_at = 9000000000000");
    await list.save(list.owner, list.items.toReversed());
    expect(await list.listUpdatedAt()).toBeGreaterThan(9_000_000_000_000);
  });

  test("stays the same when nothing changed", async () => {
    const list = await setup(["Milk", "Bread"]);
    const before = await list.listUpdatedAt();
    await list.save(list.owner, list.items);
    expect(await list.listUpdatedAt()).toBe(before);
  });
});

describe("a save from a page that's out of date", () => {
  /** The member edits and moves; the owner's page still shows `items`. */
  async function setupStale() {
    const list = await setup(["Milk", "Bread", "Eggs"]);
    const [milk, bread, eggs] = list.items;
    await list.save(list.member, [eggs, { id: milk.id, value: "Oat milk" }, bread]);
    return { ...list, milk, bread, eggs };
  }

  test("writes only the text of editedIds", async () => {
    const list = await setupStale();
    const rows = [list.milk, { id: list.bread.id, value: "Rye bread" }, list.eggs];
    await list.save(list.owner, rows, { editedIds: [list.bread.id], reordered: false });
    expect(await list.values()).toEqual(["Eggs", "Oat milk", "Rye bread"]);
  });

  test("leaves every position alone unless it reordered", async () => {
    const list = await setupStale();
    const rows = [list.milk, list.eggs];
    const changes = { deletedIds: [list.bread.id], editedIds: [], reordered: false };
    await list.save(list.owner, rows, { ...changes, ...add("Tea") });
    expect(await list.values()).toEqual(["Eggs", "Oat milk", "Tea"]);
  });

  test("keeps others' text when it did reorder", async () => {
    const list = await setupStale();
    const rows = [list.bread, list.milk, list.eggs];
    await list.save(list.owner, rows, { editedIds: [], reordered: true });
    expect(await list.values()).toEqual(["Bread", "Oat milk", "Eggs"]);
  });

  test("keeps rows it hasn't seen where they are", async () => {
    const list = await setup(["Milk", "Bread"]);
    const [milk, bread] = list.items;
    await list.save(list.member, list.items, add("Margarine"));
    await list.save(list.owner, [milk], {
      deletedIds: [bread.id],
      editedIds: [],
      reordered: false,
    });
    expect(await list.values()).toEqual(["Milk", "Margarine"]);
  });

  // Pages loaded before the fields existed don't send them.
  test("writes everything when it doesn't say what changed", async () => {
    const list = await setupStale();
    await list.save(list.owner, [list.bread, list.milk, list.eggs]);
    expect(await list.values()).toEqual(["Bread", "Milk", "Eggs"]);
  });
});
