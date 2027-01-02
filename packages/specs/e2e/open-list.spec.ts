import { randomUUID } from "node:crypto";
import { type Browser, expect, test } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import { app, holdRequests, waitForPreloadedLists } from "../integration-tests/helpers.ts";

// Opening a list from its saved copy, against the real database. What's at
// stake is decided there, not in the app: mutate_list's merge, RLS for a
// member who isn't the owner, and the recorded view. The mock only imitates
// those (integration-tests/open-list.spec.ts covers the app's side).

const admin = createClient(
  process.env.VITE_SUPABASE_URL ?? "",
  process.env.SUPABASE_SERVICE_ROLE_KEY ?? "",
  { auth: { autoRefreshToken: false, persistSession: false } },
);

const run = Date.now();
const slug = `open-list-${run}`;
const password = randomUUID();
const userIds: string[] = [];

async function createUser(role: string) {
  const email = `open-list-${role}-${run}@test.invalid`;
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  if (error) throw error;
  userIds.push(data.user.id);
  return { id: data.user.id, email };
}

/** A list of the owner's, shared with the collaborator. */
async function seedSharedList(ownerId: string, collabId: string) {
  const { data: list, error } = await admin
    .from("lists")
    .insert({ name: slug, slug, sort_order: 0, user_id: ownerId })
    .select("id")
    .single();
  if (error) throw error;

  const { error: itemsError } = await admin.from("list_items").insert(
    ["Milk", "Bread", "Eggs"].map((value, index) => ({
      list_id: list.id,
      value,
      sort_order: index,
      updated_at: Date.now(),
      updated_by: collabId,
    })),
  );
  if (itemsError) throw itemsError;

  const { error: memberError } = await admin
    .from("list_members")
    .insert({ list_id: list.id, user_id: collabId });
  if (memberError) throw memberError;

  return list.id as string;
}

async function storedItems(listId: string) {
  const { data, error } = await admin
    .from("list_items")
    .select("value")
    .eq("list_id", listId)
    .eq("state", "active");
  if (error) throw error;
  return data.map(({ value }) => value as string).sort();
}

async function countViews(listId: string, userId: string) {
  const { count, error } = await admin
    .from("list_views")
    .select("list_id", { count: "exact", head: true })
    .eq("list_id", listId)
    .eq("user_id", userId);
  if (error) throw error;
  return count;
}

async function signIn(browser: Browser, email: string) {
  const page = await browser.newPage();
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("/");
  await expect(page.getByRole("link", { name: slug })).toBeVisible();
  return page;
}

// Deleting a user takes their lists, items, memberships and views with it.
test.afterAll(async () => {
  for (const id of userIds) {
    const { error } = await admin.auth.admin.deleteUser(id);
    if (error) console.error(`Failed to delete open-list user: ${error.message}`);
  }
});

test("a shared list opens from its saved copy without losing anyone's changes", async ({
  browser,
}) => {
  const owner = await createUser("owner");
  const collab = await createUser("collab");
  const listId = await seedSharedList(owner.id, collab.id);
  const listData = app.requests.list(slug);

  const ownerPage = await signIn(browser, owner.email);
  const collabPage = await signIn(browser, collab.email);
  const ownerLink = ownerPage.getByRole("link", { name: slug });

  await test.step("home downloads the list without counting it as viewed", async () => {
    await waitForPreloadedLists(ownerPage, 1);
    await expect(ownerPage.getByText("3 unread")).toBeVisible();
    expect(await countViews(listId, owner.id)).toBe(0);
  });

  await test.step("opening it counts as a view, even when leaving at once", async () => {
    const release = await holdRequests(ownerPage, listData);
    await ownerLink.click();
    await expect(ownerPage.getByLabel("Edit Milk")).toBeVisible();
    await ownerPage.getByRole("link", { name: "Back to index" }).click();
    await expect(ownerLink).toBeVisible();
    release();
    await expect.poll(() => countViews(listId, owner.id)).toBe(1);

    await ownerPage.reload();
    await expect(ownerLink).toBeVisible();
    await expect(ownerPage.getByText(/unread/)).not.toBeVisible();
  });

  await test.step("the other member changes the list", async () => {
    await collabPage.getByRole("link", { name: slug }).click();
    await collabPage.getByLabel("New item").fill("Margarine");
    await collabPage.getByRole("button", { name: "Add" }).click();
    await expect(collabPage.getByLabel("Edit Margarine")).toBeVisible();

    await collabPage.getByRole("button", { name: "Edit Milk" }).click();
    const dialog = collabPage.getByRole("dialog", { name: "Edit item" });
    await dialog.getByLabel("Item").fill("Oat milk");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect
      .poll(() => storedItems(listId))
      .toEqual(["Bread", "Eggs", "Margarine", "Oat milk"]);
  });

  await test.step("the owner edits the old copy before the server answers", async () => {
    const release = await holdRequests(ownerPage, listData);
    await ownerLink.click();
    await expect(ownerPage.getByLabel("Edit Milk")).toBeVisible();
    await expect(ownerPage.getByLabel("Edit Margarine")).toHaveCount(0);

    await ownerPage.getByLabel("New item").fill("Pickles");
    await ownerPage.getByRole("button", { name: "Add" }).click();
    await expect(ownerPage.getByLabel("Edit Pickles")).toBeVisible();
    await ownerPage.getByRole("button", { name: "Delete Bread" }).click();
    await expect(ownerPage.getByLabel("Edit Bread")).toHaveCount(0);

    // Nothing has been sent from the old copy.
    expect(await storedItems(listId)).toEqual(["Bread", "Eggs", "Margarine", "Oat milk"]);
    release();
  });

  await test.step("both members' changes are kept, and both see them", async () => {
    const expected = ["Eggs", "Margarine", "Oat milk", "Pickles"];
    await expect.poll(() => storedItems(listId)).toEqual(expected);

    await collabPage.reload();
    for (const page of [ownerPage, collabPage]) {
      for (const item of expected) {
        await expect(page.getByLabel(`Edit ${item}`, { exact: true })).toHaveCount(1);
      }
      for (const item of ["Milk", "Bread"]) {
        await expect(page.getByLabel(`Edit ${item}`, { exact: true })).toHaveCount(0);
      }
    }
  });

  // Home keeps its saved copy unless lists.updated_at has changed, which only
  // the real mutate_list can get wrong.
  await test.step("home shows a later change, not just its saved copy", async () => {
    await ownerPage.getByRole("link", { name: "Back to index" }).click();
    await expect(ownerLink).toBeVisible();
    await ownerPage.reload();
    await expect(ownerLink).toBeVisible();
    await expect(ownerPage.getByText(/unread/)).not.toBeVisible();

    await collabPage.getByLabel("New item").fill("Tea");
    await collabPage.getByRole("button", { name: "Add" }).click();
    await expect.poll(() => storedItems(listId)).toContain("Tea");

    await ownerPage.reload();
    await expect(ownerPage.getByText("1 unread")).toBeVisible();
  });

  await ownerPage.close();
  await collabPage.close();
});
