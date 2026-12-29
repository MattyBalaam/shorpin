import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS = join(import.meta.dirname, "../../../supabase/migrations");

/** The parts of Supabase the migrations rely on. */
const SUPABASE_STUB = `
  CREATE ROLE anon;
  CREATE ROLE authenticated;
  CREATE ROLE service_role;

  CREATE SCHEMA auth;
  GRANT USAGE ON SCHEMA auth TO public;
  CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
    $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

  ALTER DEFAULT PRIVILEGES IN SCHEMA public
    GRANT ALL ON TABLES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public
    GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
`;

/** An in-process Postgres with every migration applied. */
export async function createDatabase() {
  const pg = new PGlite();
  await pg.exec(SUPABASE_STUB);
  for (const file of (await readdir(MIGRATIONS)).sort()) {
    await pg.exec(await readFile(join(MIGRATIONS, file), "utf8"));
  }

  return {
    /** Runs a query with full access, for setting up and checking. */
    async query<Row>(sql: string, params: unknown[] = []) {
      return (await pg.query<Row>(sql, params)).rows;
    },
    /** Runs a query as a signed-in user, with row-level security applied. */
    queryAs<Row>(userId: string, sql: string, params: unknown[] = []) {
      return pg.transaction(async (transaction) => {
        await transaction.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [userId]);
        await transaction.exec("SET LOCAL ROLE authenticated");
        return (await transaction.query<Row>(sql, params)).rows;
      });
    },
    close: () => pg.close(),
  };
}

export type Database = Awaited<ReturnType<typeof createDatabase>>;

/** Two users and a list of the owner's, shared with the member. */
export async function seedSharedList(database: Database, values: string[]) {
  const owner = crypto.randomUUID();
  const member = crypto.randomUUID();
  const listId = crypto.randomUUID();
  const slug = `list-${listId}`;
  const items = values.map((value) => ({ id: crypto.randomUUID(), value }));

  await database.query(
    "INSERT INTO auth.users VALUES ($1, 'owner@test.invalid'), ($2, 'member@test.invalid')",
    [owner, member],
  );
  await database.query(
    `INSERT INTO lists (id, name, slug, user_id, sort_order, updated_at)
     VALUES ($1, 'Shopping', $2, $3, 0, 1000)`,
    [listId, slug, owner],
  );
  await database.query("INSERT INTO list_members (list_id, user_id) VALUES ($1, $2)", [
    listId,
    member,
  ]);
  for (const [index, { id, value }] of items.entries()) {
    await database.query(
      `INSERT INTO list_items (id, list_id, value, sort_order, updated_at)
       VALUES ($1, $2, $3, $4, 1000)`,
      [id, listId, value, index],
    );
  }

  return { owner, member, listId, slug, items };
}
