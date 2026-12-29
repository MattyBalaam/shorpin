import { afterAll, beforeAll, expect, test } from "vitest";
import { createDatabase, type Database, seedSharedList } from "./database.ts";

let database: Database;
beforeAll(async () => {
  database = await createDatabase();
});
afterAll(() => database.close());

// What home's create action relies on to recognise a repeated request
// (home.server.ts): the second insert fails, and the list can be read by id.
test("a list id can only be used once, and its owner can still look it up", async () => {
  const { owner, member } = await seedSharedList(database, []);
  const id = crypto.randomUUID();
  const insert = (slug: string) =>
    database.queryAs(
      owner,
      "INSERT INTO lists (id, name, slug, user_id, sort_order) VALUES ($1, 'Holiday', $2, $3, 1)",
      [id, slug, owner],
    );
  const find = (user: string) =>
    database.queryAs(user, "SELECT slug, state FROM lists WHERE id = $1", [id]);

  await insert("holiday");
  await expect(insert("holiday-1")).rejects.toMatchObject({ code: "23505" });
  expect(await find(owner)).toEqual([{ slug: "holiday", state: "active" }]);

  await database.queryAs(owner, "UPDATE lists SET state = 'deleted' WHERE id = $1", [id]);
  expect(await find(owner)).toEqual([{ slug: "holiday", state: "deleted" }]);
  expect(await find(member)).toEqual([]);
});
