import type { Browser, Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
  app,
  expectPageSnapshot,
  isGet,
  isPost,
  login,
  queuedMutationCount,
  type TestContext,
} from "./helpers";

const baseURL = `http://localhost:${process.env.APP_SERVER_PORT ?? "5174"}`;

const listPath = (slug: string) => `/lists/${slug}`;

/** Loads (GET) and saves (POST) of the shopping list's data. */
const shoppingData = app.requests.list("shopping");
/** Saves of changes to it that were queued first, such as those made offline. */
const shoppingReplay = app.requests.listReplay("shopping");

/** Every request that could save a change to it, or that saving one needs. */
const shoppingSaves = (url: URL) =>
  shoppingData(url) || shoppingReplay(url) || app.requests.listPreload(url);

/**
 * Navigate straight to the list route and wait for client hydration.
 * Deletes and reorders are driven by client-side React state, so tests must
 * not interact until the route has hydrated (signalled by root.tsx setting data-hydrated-path).
 */
async function openList(page: Page, slug: string) {
  await page.goto(listPath(slug));
  await page.waitForURL(listPath(slug));
  await expect(page.locator(`html[data-hydrated-path="${listPath(slug)}"]`)).toBeAttached();
}

/**
 * Counts the page's realtime join replies for list channels. The channel joins
 * lazily after render, so a test that expects a broadcast must wait for the
 * join first, or the broadcast can go out before anyone is listening.
 */
async function trackListChannelJoins(page: Page) {
  let joins = 0;
  await page.routeWebSocket(/\/realtime\//, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((message) => {
      // Phoenix v2 frames: [join_ref, ref, topic, event, payload].
      const [, , topic, event] = JSON.parse(String(message)) as unknown[];
      if (event === "phx_reply" && String(topic).includes("list-")) joins += 1;
      ws.send(message);
    });
  });
  return () => joins;
}

test("list shows all items", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");

  await expect(page.getByLabel("Edit Milk")).toBeVisible();
  await expect(page.getByLabel("Edit Bread")).toBeVisible();
  await expect(page.getByLabel("Edit Eggs")).toBeVisible();
});

test("list empty list shows the placeholder prompt", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "owner-empty");

  // The only textbox on an empty list is the "add new item" input
  await expect(page.getByRole("textbox")).toHaveCount(1);
  await expect(page.getByText("No items yet — add one below")).toBeVisible();
});

test("owner can add an item on list", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "owner-empty");

  await page.getByLabel("New item").fill("Butter");
  await page.getByRole("button", { name: "Add" }).click();

  await expect(page.getByLabel("Edit Butter")).toBeVisible();
});

test("an item added to a long list is scrolled into view @webkit", async ({ page, ctx }) => {
  // A short viewport so a handful of rows overflows the list's scroll area.
  await page.setViewportSize({ width: 375, height: 420 });
  await login(page, ctx.ownerEmail);
  await openList(page, "owner-empty");
  // A slow network keeps the placeholder up long enough to scroll into view
  // before the saved row replaces it, as on a phone. Dropping the placeholder
  // a commit early clamps the scroll position in WebKit only.
  await page.route(/\/lists\/owner-empty/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    await route.continue();
  });

  for (const value of ["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight"]) {
    await page.getByLabel("New item").fill(value);
    await page.getByRole("button", { name: "Add" }).click();
    const row = page.locator("li", { has: page.getByLabel(`Edit ${value}`) });
    await expect(row).toBeVisible();
    // Whole row, not just a sliver: the saved row is taller than its
    // placeholder. Measured against the scroll area by hand, because WebKit's
    // toBeInViewport doesn't count the scroll area's clipping.
    await expect
      .poll(() =>
        row.evaluate((li) => {
          const scroller = li.closest("ul")?.parentElement;
          if (!scroller) return Infinity;
          return li.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom;
        }),
      )
      .toBeLessThanOrEqual(0);
  }
});

test("item with a URL shows a single open-link control", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "owner-empty");

  await page.getByLabel("New item").fill("Docs https://example.com/guide");
  await page.getByRole("button", { name: "Add" }).click();

  const itemRow = page
    .locator("li")
    .filter({ has: page.getByLabel("Edit Docs https://example.com/guide") });
  const openLink = itemRow.getByRole("link", { name: "Open link" });

  await expect(openLink).toBeVisible();
  await expect(openLink).toHaveAttribute("href", "https://example.com/guide");
  await expect(itemRow.getByRole("link")).toHaveCount(1);
});

/**
 * Drags a row horizontally from its drag handle, the gesture that both
 * reorders (vertical) and swipe-deletes (horizontal) list items.
 */
async function swipeHandle(
  page: Page,
  label: string,
  {
    distance,
    steps,
    holdBeforeRelease = 0,
  }: { distance: number; steps: number; holdBeforeRelease?: number },
) {
  const box = await page.getByLabel(label).boundingBox();
  if (!box) throw new Error(`Unable to determine position of "${label}"`);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;

  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + distance, y, { steps });
  if (holdBeforeRelease) await page.waitForTimeout(holdBeforeRelease);
  await page.mouse.up();
}

test("swiping an item far enough deletes it and persists", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");

  // Slow swipe well past the distance threshold so velocity plays no part.
  await swipeHandle(page, "Reorder Milk", { distance: -200, steps: 20, holdBeforeRelease: 200 });

  await expect(page.getByLabel("Edit Milk")).not.toBeVisible();

  await openList(page, "shopping");
  await expect(page.getByLabel("Edit Milk")).toHaveCount(0);
  await expect(page.getByLabel("Edit Bread")).toBeVisible();
  await expect(page.getByLabel("Edit Eggs")).toBeVisible();
});

test("deleting items one after another offline removes just those, and keeps an offline add", async ({
  page,
  context,
  ctx,
}) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");
  await context.setOffline(true);
  await expect(page.getByText("Offline", { exact: true })).toBeVisible();

  await page.getByLabel("New item").fill("Offline butter");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByLabel("Edit Offline butter")).toBeVisible();
  for (const [index, item] of ["Milk", "Bread"].entries()) {
    // The add scrolled the list to its end.
    await page.getByLabel(`Reorder ${item}`).scrollIntoViewIfNeeded();
    await swipeHandle(page, `Reorder ${item}`, {
      distance: -200,
      steps: 20,
      holdBeforeRelease: 200,
    });
    await expect(page.getByLabel(`Edit ${item}`)).toHaveCount(0);
    // Queued once the row has collapsed, after the add before it.
    await expect.poll(() => queuedMutationCount(page)).toBe(index + 2);
  }

  const synced = page.waitForResponse(isPost(shoppingReplay));
  await context.setOffline(false);
  await synced;

  await openList(page, "shopping");
  await expect(page.getByLabel("Edit Eggs")).toBeVisible();
  await expect(page.getByLabel("Edit Offline butter")).toHaveCount(1);
  await expect(page.getByLabel("Edit Milk")).toHaveCount(0);
  await expect(page.getByLabel("Edit Bread")).toHaveCount(0);
});

test("a quick short fling deletes an item", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");

  // Under the distance threshold, but fast enough to count as a fling.
  // Dispatched in-page: page.mouse steps are separate CDP round trips, and on
  // a loaded CI runner their spacing alone can drop velocity under threshold.
  await page.getByLabel("Reorder Bread").evaluate(async (handle) => {
    const { x, y, width, height } = handle.getBoundingClientRect();
    const init = (dx: number): PointerEventInit => ({
      pointerId: 1,
      isPrimary: true,
      bubbles: true,
      button: 0,
      clientX: x + width / 2 + dx,
      clientY: y + height / 2,
    });

    handle.dispatchEvent(new PointerEvent("pointerdown", init(0)));
    for (const dx of [30, 60, 90]) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      window.dispatchEvent(new PointerEvent("pointermove", init(dx)));
    }
    window.dispatchEvent(new PointerEvent("pointerup", init(90)));
  });

  await expect(page.getByLabel("Edit Bread")).not.toBeVisible();
  await expect(page.getByLabel("Edit Milk")).toBeVisible();
});

test("a slow short swipe springs the item back instead of deleting", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");

  await swipeHandle(page, "Reorder Eggs", { distance: -80, steps: 10, holdBeforeRelease: 200 });

  const row = page.locator("li").filter({ has: page.getByLabel("Edit Eggs") });
  await expect(row).toBeVisible();
  // Settles back to rest with no leftover offset or lift.
  await expect(row).toHaveCSS("transform", "none");
});

test("editing an item in the modal saves the new value", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");

  await page.getByRole("button", { name: "Edit Milk" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit item" });
  await expect(dialog.getByLabel("Item")).toHaveValue("Milk");

  await dialog.getByLabel("Item").fill("Oat Milk");
  await dialog.getByRole("button", { name: "Save" }).click();

  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit Oat Milk" })).toBeVisible();
  // Values are plain text now, not editable fields.
  await expect(page.locator("li textarea")).toHaveCount(0);

  await openList(page, "shopping");
  await expect(page.getByRole("button", { name: "Edit Oat Milk" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit Milk" })).toHaveCount(0);
});

// Resolves once a save of the shopping list has been answered, so a test can
// reload without aborting it, or edit again without two saves racing.
function shoppingSaved(page: Page) {
  return page.waitForResponse(isPost(shoppingData));
}

test("an item added as 'text [tag]' shows its tag, which the modal edits", async ({
  page,
  ctx,
}) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");

  await page.getByLabel("New item").fill("Oat milk [dairy]");
  const added = shoppingSaved(page);
  await page.getByRole("button", { name: "Add" }).click();
  await added;

  const row = page.locator("li").filter({ has: page.getByLabel("Edit Oat milk") });
  await expect(row.getByText("tag: dairy")).toBeVisible();

  await page.getByRole("button", { name: "Edit Oat milk" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit item" });
  await expect(dialog.getByLabel("Item")).toHaveValue("Oat milk");
  await expect(dialog.getByLabel("Tag")).toHaveValue("dairy");

  await dialog.getByLabel("Tag").fill("fridge");
  // The open tag list sits over Save; tapping elsewhere closes it.
  await dialog.getByLabel("Item").click();
  const edited = shoppingSaved(page);
  await dialog.getByRole("button", { name: "Save" }).click();
  await edited;

  await openList(page, "shopping");
  await expect(row.getByText("tag: fridge")).toBeVisible();
  await expect(row.getByText("tag: dairy")).toHaveCount(0);
});

// The add box sits inside the list form, which every save submits whole. Its
// text used to go along on an edit or delete, and the server added it: a
// duplicate when an add was still clearing, or text the user never added.
test("text left in the add box isn't added by an edit or a delete", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");

  await page.getByLabel("New item").fill("Not added yet");

  await page.getByRole("button", { name: "Edit Milk" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit item" });
  await dialog.getByLabel("Item").fill("Semi-skimmed milk");
  const edited = shoppingSaved(page);
  await dialog.getByRole("button", { name: "Save" }).click();
  await edited;

  const deleted = shoppingSaved(page);
  await page.getByRole("button", { name: "Delete Bread" }).click();
  await deleted;

  // Still there to add on purpose.
  await expect(page.getByLabel("New item")).toHaveValue("Not added yet");

  await openList(page, "shopping");
  await expect(page.getByLabel("Edit Semi-skimmed milk")).toBeVisible();
  await expect(page.getByLabel("Edit Bread")).toHaveCount(0);
  await expect(page.getByLabel("Edit Not added yet")).toHaveCount(0);
});

// Adding is a plain form post, so it works before (or without) hydration:
// the Add button and Enter both send submitAction=add, which is what the
// server adds `new` on.
test("without JavaScript, Add and Enter still add items", async ({ browser, page, ctx }) => {
  await login(page, ctx.ownerEmail);
  const noJsContext = await browser.newContext({
    baseURL,
    javaScriptEnabled: false,
    storageState: await page.context().storageState(),
  });
  try {
    const noJsPage = await noJsContext.newPage();
    await noJsPage.goto(listPath("shopping"));

    await noJsPage.getByLabel("New item").fill("Clicked butter");
    await noJsPage.getByRole("button", { name: "Add" }).click();
    await expect(noJsPage.getByLabel("Edit Clicked butter")).toBeVisible();

    await noJsPage.getByLabel("New item").fill("Entered jam");
    await noJsPage.getByLabel("New item").press("Enter");
    await expect(noJsPage.getByLabel("Edit Entered jam")).toBeVisible();

    await noJsPage.goto(listPath("shopping"));
    await expect(noJsPage.getByLabel("Edit Clicked butter")).toHaveCount(1);
    await expect(noJsPage.getByLabel("Edit Entered jam")).toHaveCount(1);
  } finally {
    await noJsContext.close();
  }
});

// On iOS, tapping an option blurs the input before the click lands, which
// used to close the list and let the click fall through to the dialog,
// closing it without saving.
test("picking a tag from the list keeps the edit modal open @webkit", async ({
  page,
  ctx,
  hasTouch,
}) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");

  await page.getByRole("button", { name: "Edit Milk" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit item" });
  // A tap on touch devices, for its event order (blur before click).
  const press = (locator: Locator) => (hasTouch ? locator.tap() : locator.click());
  await press(dialog.getByLabel("Tag"));
  await press(page.getByRole("option", { name: "fruit" }));

  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Tag")).toHaveValue("fruit");

  const edited = shoppingSaved(page);
  await dialog.getByRole("button", { name: "Save" }).click();
  await edited;
  const row = page.locator("li").filter({ has: page.getByLabel("Edit Milk") });
  await expect(row.getByText("tag: fruit")).toBeVisible();
});

test("a tag can be added and cleared in the edit modal", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");

  const row = page.locator("li").filter({ has: page.getByLabel("Edit Milk") });
  const dialog = page.getByRole("dialog", { name: "Edit item" });

  await page.getByRole("button", { name: "Edit Milk" }).click();
  await dialog.getByLabel("Tag").fill("dairy");
  const tagged = shoppingSaved(page);
  await dialog.getByLabel("Tag").press("Enter");
  await expect(row.getByText("tag: dairy")).toBeVisible();
  await tagged;

  await page.getByRole("button", { name: "Edit Milk" }).click();
  await dialog.getByLabel("Tag").fill("");
  // The open tag list sits over Save; tapping elsewhere closes it.
  await dialog.getByLabel("Item").click();
  const cleared = shoppingSaved(page);
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toHaveCount(0);
  await cleared;

  await openList(page, "shopping");
  await expect(row).toBeVisible();
  await expect(row.getByText("tag: dairy")).toHaveCount(0);
});

test("grouping by tag gathers tagged items and saves the order", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");

  const editLabels = () =>
    page
      .locator('button[aria-label^="Edit "]')
      .evaluateAll((elements) => elements.map((element) => element.getAttribute("aria-label")));
  // Each group sits where its first item was: untagged (led by Milk), then
  // dairy (Cheese), fruit (Bananas), veg (Tomatoes), meat, household.
  const groupedTail = [
    "Edit Cheese",
    "Edit Yogurt",
    "Edit Bananas",
    "Edit Apples",
    "Edit Tomatoes",
    "Edit Onions",
    "Edit Carrots",
    "Edit Chicken",
    "Edit Washing-up liquid",
    "Edit Toilet roll",
  ];

  const grouped = shoppingSaved(page);
  await page.getByRole("button", { name: "Group" }).click();
  await expect.poll(async () => (await editLabels()).slice(-10)).toEqual(groupedTail);
  await grouped;
  expect((await editLabels())[0]).toBe("Edit Milk");

  await openList(page, "shopping");
  await expect.poll(async () => (await editLabels()).slice(-10)).toEqual(groupedTail);

  await page.getByRole("button", { name: "Group" }).click();
  await expect(page.getByText("Already grouped by tag")).toBeVisible();
});

test("the add bar's tag combobox tags each new item until a reload", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");

  const tag = page.getByRole("combobox", { name: "Tag" });
  const suggestions = page.getByRole("listbox", { name: "Suggestions" });
  const newItem = page.getByLabel("New item");

  await tag.click();
  await expect(suggestions.getByRole("option")).toHaveText([
    "dairy",
    "fruit",
    "household",
    "meat",
    "veg",
  ]);
  await suggestions.getByRole("option", { name: "dairy" }).click();
  await expect(tag).toHaveValue("dairy");

  await newItem.fill("Oat milk");
  await page.getByRole("button", { name: "Add" }).click();
  const row = page.locator("li").filter({ has: page.getByLabel("Edit Oat milk") });
  await expect(row.getByText("tag: dairy")).toBeVisible();
  await expect(tag).toHaveValue("dairy");

  // The tag carries on to the next add.
  await newItem.fill("Kefir");
  await newItem.press("Enter");
  const kefir = page.locator("li").filter({ has: page.getByLabel("Edit Kefir") });
  await expect(kefir.getByText("tag: dairy")).toBeVisible();

  // A tag typed into the value wins over the combobox's.
  await newItem.fill("Brie [deli]");
  await page.getByRole("button", { name: "Add" }).click();
  const brie = page.locator("li").filter({ has: page.getByLabel("Edit Brie") });
  await expect(brie.getByText("tag: deli")).toBeVisible();

  // A new tag can be typed here too; Enter with nothing highlighted adds.
  await tag.fill("bakery");
  await newItem.fill("Bagels");
  await tag.focus();
  await tag.press("Enter");
  const bagels = page.locator("li").filter({ has: page.getByLabel("Edit Bagels") });
  await expect(bagels.getByText("tag: bakery")).toBeVisible();

  await page.reload();
  await expect(row.getByText("tag: dairy")).toBeVisible();
  await expect(tag).toHaveValue("");
});

test("the edit modal's tag combobox lists, filters, picks and adds tags", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");

  await page.getByRole("button", { name: "Edit Milk" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit item" });
  const tag = dialog.getByRole("combobox", { name: "Tag" });
  const suggestions = dialog.getByRole("listbox", { name: "Suggestions" });

  // The list floats over the dialog rather than pushing its contents down.
  const save = dialog.getByRole("button", { name: "Save" });
  const saveBefore = await save.boundingBox();
  await tag.focus();
  await expect(suggestions).toBeVisible();
  expect(await save.boundingBox()).toEqual(saveBefore);
  await expect(suggestions.getByRole("option")).toHaveText([
    "dairy",
    "fruit",
    "household",
    "meat",
    "veg",
  ]);

  // Typing filters; arrowing to an option and pressing Enter picks it
  // without saving.
  await tag.fill("da");
  await expect(suggestions.getByRole("option")).toHaveText(["dairy", 'Add "da"']);
  await tag.press("ArrowDown");
  await expect(tag).toHaveAttribute("aria-activedescendant", /.+/);
  await tag.press("Enter");
  await expect(tag).toHaveValue("dairy");
  await expect(suggestions).toBeHidden();
  await expect(dialog).toBeVisible();

  // With a tag chosen, opening again shows every tag, not just the match.
  await tag.click();
  await expect(suggestions.getByRole("option")).toHaveText([
    "dairy",
    "fruit",
    "household",
    "meat",
    "veg",
  ]);
  await expect(suggestions.locator('[data-current="true"]')).toHaveText("dairy");

  // A new tag is offered as "Add …"; Escape closes only the list.
  await tag.fill("deli");
  await suggestions.getByRole("option", { name: 'Add "deli"' }).click();
  await expect(tag).toHaveValue("deli");
  await tag.fill("del");
  await tag.press("Escape");
  await expect(suggestions).toBeHidden();
  await expect(dialog).toBeVisible();

  await tag.fill("deli");
  // The open tag list sits over Save; tapping elsewhere closes it.
  await dialog.getByLabel("Item").click();
  const saved = shoppingSaved(page);
  await dialog.getByRole("button", { name: "Save" }).click();
  await saved;
  const row = page.locator("li").filter({ has: page.getByLabel("Edit Milk") });
  await expect(row.getByText("tag: deli")).toBeVisible();
});

test("pressing Enter in the edit modal saves", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");

  await page.getByRole("button", { name: "Edit Bread" }).click();
  const textarea = page.getByRole("dialog", { name: "Edit item" }).getByLabel("Item");
  await textarea.fill("Sourdough");
  await textarea.press("Enter");

  await expect(page.getByRole("button", { name: "Edit Sourdough" })).toBeVisible();
});

test("cancelling the edit modal leaves the item unchanged", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");

  for (const dismiss of ["cancel button", "escape"] as const) {
    await page.getByRole("button", { name: "Edit Eggs" }).click();
    const dialog = page.getByRole("dialog", { name: "Edit item" });
    await dialog.getByLabel("Item").fill("Duck eggs");
    if (dismiss === "escape") await page.keyboard.press("Escape");
    else await dialog.getByRole("button", { name: "Cancel" }).click();

    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Edit Eggs" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Edit Duck eggs" })).toHaveCount(0);
  }
});

test("when offline, the offline indicator appears and cached list data remains visible", async ({
  page,
  ctx,
  context,
}) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");
  await expect(page.getByLabel("Edit Milk")).toBeVisible();

  await context.setOffline(true);

  await expect(page.getByText("Offline", { exact: true })).toBeVisible();
  // Items should remain visible from the clientLoader cache
  await expect(page.getByLabel("Edit Milk")).toBeVisible();
  await expect(page.getByLabel("Edit Bread")).toBeVisible();
  await expect(page.getByLabel("Edit Eggs")).toBeVisible();
});

test("an item added offline syncs to the server on reconnect", async ({ page, ctx, context }) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");
  await expect(page.getByLabel("Edit Milk")).toBeVisible();

  await context.setOffline(true);
  await expect(page.getByText("Offline", { exact: true })).toBeVisible();

  // Add while offline — the clientAction stores it locally. Generous
  // timeout: under full-suite load this client-side-only step has been
  // observed occasionally slow, consistent with resource contention rather
  // than a functional issue — it's instant and 100% reliable in isolation.
  await page.getByLabel("New item").fill("Offline butter");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByLabel("Edit Offline butter")).toBeVisible({ timeout: 10_000 });

  // Reconnect sync fetches fresh server state before rebasing and
  // resubmitting (so it doesn't resurrect anything changed concurrently by
  // another device) — wait for that resubmission to actually land before
  // reloading, rather than just the "syncing" toast, since a full reload
  // aborts any request still in flight.
  const syncSubmitted = page.waitForResponse(isPost(shoppingReplay));

  await context.setOffline(false);

  // onOnline fires: resubmit persists the local edits, indicator clears
  await expect(page.getByText("Back online - syncing changes")).toBeVisible();
  await syncSubmitted;
  await expect(page.getByText("Offline", { exact: true })).not.toBeVisible();

  // The offline item must survive a full reload — i.e. it reached the server
  await openList(page, "shopping");
  await expect(page.getByLabel("Edit Offline butter")).toBeVisible();
});

test("an add that fails before the browser reports offline is queued, not an error", async ({
  page,
  ctx,
}) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");
  await expect(page.getByLabel("Edit Milk")).toBeVisible();

  // A dead connection that navigator.onLine hasn't noticed yet — what a
  // phone does for a few seconds after losing signal.
  await page.route(shoppingSaves, (route) => route.abort("internetdisconnected"));

  await page.getByLabel("New item").fill("Lie-fi butter");
  await page.getByRole("button", { name: "Add" }).click();

  await expect(page.getByLabel("Edit Lie-fi butter")).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" })).toHaveCount(0);
  await expect.poll(() => queuedMutationCount(page)).toBeGreaterThan(0);

  // No offline→online transition happens, so the sync's own backoff retry
  // has to deliver it once the server is reachable.
  await page.unroute(shoppingSaves);
  await expect.poll(() => queuedMutationCount(page), { timeout: 10_000 }).toBe(0);

  await openList(page, "shopping");
  await expect(page.getByLabel("Edit Lie-fi butter")).toHaveCount(1);
});

test("an add whose response is lost isn't duplicated when the queued copy syncs", async ({
  page,
  ctx,
}) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");
  await expect(page.getByLabel("Edit Milk")).toBeVisible();

  // The POST reaches the server and is applied, but the response never
  // makes it back, so the client queues the same add offline.
  await page.route(shoppingSaves, async (route) => {
    if (route.request().method() === "POST") await route.fetch();
    await route.abort("internetdisconnected");
  });

  await page.getByLabel("New item").fill("Lost-response jam");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByLabel("Edit Lost-response jam")).toBeVisible();
  await expect.poll(() => queuedMutationCount(page)).toBeGreaterThan(0);

  await page.unroute(shoppingSaves);
  await expect.poll(() => queuedMutationCount(page), { timeout: 10_000 }).toBe(0);

  await openList(page, "shopping");
  await expect(page.getByLabel("Edit Lost-response jam")).toHaveCount(1);
});

test("multiple items added offline all sync to the server on reconnect", async ({
  page,
  ctx,
  context,
}) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");
  await expect(page.getByLabel("Edit Milk")).toBeVisible();

  await context.setOffline(true);
  await expect(page.getByText("Offline", { exact: true })).toBeVisible();

  await page.getByLabel("New item").fill("Offline flour");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByLabel("Edit Offline flour")).toBeVisible({ timeout: 10_000 });

  await page.getByLabel("New item").fill("Offline sugar");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByLabel("Edit Offline sugar")).toBeVisible({ timeout: 10_000 });

  const syncSubmitted = page.waitForResponse(isPost(shoppingReplay));

  await context.setOffline(false);

  await expect(page.getByText("Back online - syncing changes")).toBeVisible();
  await syncSubmitted;
  await expect(page.getByText("Offline", { exact: true })).not.toBeVisible();

  // Both offline additions must survive a full reload — i.e. both actually
  // reached the server, not just the most recent one. mutate_list previously
  // only ever inserted a single new row per resync request (see migration
  // 20260806000000), so before that fix only "Offline sugar" would persist.
  await openList(page, "shopping");
  await expect(page.getByLabel("Edit Offline flour")).toBeVisible();
  await expect(page.getByLabel("Edit Offline sugar")).toBeVisible();
});

test.describe(() => {
  // The SW would forward the intercepted POST itself, delivering it twice
  // before the reload and muddying what this test isolates.
  test.use({ serviceWorkers: "block" });

  test("a reload while a sync is in flight doesn't duplicate offline additions", async ({
    page,
    ctx,
    context,
  }) => {
    await login(page, ctx.ownerEmail);
    await openList(page, "shopping");
    await expect(page.getByLabel("Edit Milk")).toBeVisible();

    await context.setOffline(true);
    await page.getByLabel("New item").fill("Offline butter");
    await page.getByRole("button", { name: "Add" }).click();
    await expect(page.getByLabel("Edit Offline butter")).toBeVisible({ timeout: 10_000 });

    // Edits only leave the queue once the sync POST's response arrives.
    // Let the POST reach the server but never hand its response back, then
    // reload — as if the tab were reloaded or closed mid-request. The server
    // has applied the addition, but the queue survives into the next mount.
    let delivered!: () => void;
    const syncDelivered = new Promise<void>((resolve) => {
      delivered = resolve;
    });
    await page.route(shoppingReplay, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await route.fetch();
      delivered();
    });

    await context.setOffline(false);
    await syncDelivered;
    await page.unroute(shoppingReplay);

    // The remount retries the still-queued edit, rebased onto fresh server
    // state that already contains the addition.
    await openList(page, "shopping");
    await expect.poll(() => queuedMutationCount(page)).toBe(0);

    await openList(page, "shopping");
    await expect(page.getByLabel("Edit Offline butter")).toHaveCount(1);
  });
});

test("an edit queued when the session has expired is sent after signing in again", async ({
  page,
  ctx,
  context,
}) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");
  await context.setOffline(true);
  await page.getByLabel("New item").fill("Offline butter");
  await page.getByRole("button", { name: "Add" }).click();
  await expect.poll(() => queuedMutationCount(page)).toBe(1);

  await context.clearCookies();
  await context.setOffline(false);
  await page.waitForURL("/login");
  expect(await queuedMutationCount(page)).toBe(1);

  // Nothing goes offline again, so being back in the app has to be enough.
  await login(page, ctx.ownerEmail);
  await expect.poll(() => queuedMutationCount(page)).toBe(0);
  await openList(page, "shopping");
  await expect(page.getByLabel("Edit Offline butter")).toHaveCount(1);
});

test.describe("when the database rejects a reconnect sync", () => {
  // The mock fails any save that adds an item with this name.
  const REJECTED = "__fail__";

  async function addOffline(page: Page, item: string) {
    await page.getByLabel("New item").fill(item);
    await page.getByRole("button", { name: "Add" }).click();
    await expect.poll(() => queuedMutationCount(page)).toBe(1);
  }

  test("the edit stays queued and is sent again", async ({ page, ctx, context }) => {
    await login(page, ctx.ownerEmail);
    await openList(page, "shopping");
    await context.setOffline(true);
    await addOffline(page, "Rejected-butter");

    // Has the first two saves fail in the app itself, by renaming the item.
    let saves = 0;
    await page.route(shoppingReplay, async (route, request) => {
      if (request.method() !== "POST") return route.continue();
      saves += 1;
      if (saves > 2) return route.continue();
      const body = request.postData() ?? "";
      expect(body).toContain("Rejected-butter");
      await route.continue({ postData: body.replaceAll("Rejected-butter", REJECTED) });
    });
    await context.setOffline(false);

    await expect.poll(() => saves, { timeout: 15_000 }).toBe(3);
    await expect.poll(() => queuedMutationCount(page)).toBe(0);

    await openList(page, "shopping");
    await expect(page.getByLabel("Edit Rejected-butter")).toHaveCount(1);
  });

  test("it stops retrying, but keeps the edit for the next visit", async ({
    page,
    ctx,
    context,
  }) => {
    test.slow();
    await login(page, ctx.ownerEmail);
    await openList(page, "shopping");
    await context.setOffline(true);
    await addOffline(page, REJECTED);

    let saves = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && shoppingReplay(new URL(request.url()))) saves += 1;
    });
    await context.setOffline(false);

    await expect(page.getByText("Couldn't save your changes", { exact: false })).toBeVisible({
      timeout: 30_000,
    });
    // Nothing more is sent, straight away or on a timer.
    await page.waitForTimeout(3_000);
    expect(saves).toBe(5);
    expect(await queuedMutationCount(page)).toBe(1);
    await expect(page.getByLabel(`Edit ${REJECTED}`)).toBeVisible();

    await openList(page, "shopping");
    await expect.poll(() => saves).toBeGreaterThan(5);
    expect(await queuedMutationCount(page)).toBe(1);
  });
});

test("a save answered by the login page doesn't drop the queued edit", async ({
  page,
  ctx,
  context,
}) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");
  await context.setOffline(true);
  await page.getByLabel("New item").fill("Offline butter");
  await page.getByRole("button", { name: "Add" }).click();
  await expect.poll(() => queuedMutationCount(page)).toBe(1);

  // The session expires just before the save: fetch() follows the redirect,
  // and the login page itself answers with a 200.
  let redirected = 0;
  await page.route(shoppingReplay, async (route, request) => {
    if (request.method() !== "POST") return route.continue();
    redirected += 1;
    await route.fulfill({ status: 303, headers: { Location: "/login" } });
  });
  await context.setOffline(false);
  await expect.poll(() => redirected).toBe(1);
  await page.waitForTimeout(300);
  expect(await queuedMutationCount(page)).toBe(1);

  await page.unroute(shoppingReplay);
  await openList(page, "shopping");
  await expect.poll(() => queuedMutationCount(page)).toBe(0);
  await openList(page, "shopping");
  await expect(page.getByLabel("Edit Offline butter")).toHaveCount(1);
});

test("a concurrent addition from another device survives reconnect sync", async ({
  browser,
  ctx,
}, testInfo) => {
  // Two browser contexts, two logins, two offline round-trips — inherently
  // slower than most tests here, and has been observed to butt up against
  // the default per-test timeout under full-suite CI load, surfacing as a
  // misleading "Target page has been closed" once Playwright tears down
  // the contexts mid-test rather than a clear timeout error.
  testInfo.slow();

  const ownerContext = await browser.newContext({ baseURL });
  const collabContext = await browser.newContext({ baseURL });
  try {
    const ownerPage = await ownerContext.newPage();
    const collabPage = await collabContext.newPage();

    await login(ownerPage, ctx.ownerEmail);
    await login(collabPage, ctx.collabEmail);

    await openList(ownerPage, "shopping");

    await ownerContext.setOffline(true);
    await expect(ownerPage.getByText("Offline", { exact: true })).toBeVisible();

    // Owner deletes Milk while offline — a pure edit/delete, no addition, so
    // this isolates the concurrency behaviour. Generous timeouts throughout this test:
    // under full-suite load these client-side/animation-dependent steps have
    // been observed occasionally slow, consistent with resource contention
    // rather than a functional issue — reliable and near-instant in isolation.
    await ownerPage.getByRole("button", { name: "Delete Milk" }).click();
    await expect(ownerPage.getByLabel("Edit Milk")).not.toBeVisible({ timeout: 10_000 });

    // Meanwhile, another device (online) adds an item to the same list.
    // Replaying the owner's stale full-array snapshot naively would make
    // mutate_list treat Margarine as "not in what I submitted" and
    // soft-delete it — this is exactly the bug rebaseListItems exists to
    // avoid.
    await openList(collabPage, "shopping");
    await collabPage.getByLabel("New item").fill("Margarine");
    await collabPage.getByRole("button", { name: "Add" }).click();
    await expect(collabPage.getByLabel("Edit Margarine")).toBeVisible({ timeout: 10_000 });

    const syncSubmitted = ownerPage.waitForResponse(isPost(shoppingReplay));

    // No check for the "Back online" notification: the collaborator's
    // broadcast can arrive just after it and be shown in front of it.
    await ownerContext.setOffline(false);
    await syncSubmitted;
    await expect(ownerPage.getByText("Offline", { exact: true })).not.toBeVisible();

    // Reload to confirm both changes actually reached the server: the
    // collaborator's concurrent addition survived, and the owner's own
    // offline deletion was applied.
    await openList(ownerPage, "shopping");
    await expect(ownerPage.getByLabel("Edit Margarine")).toBeVisible();
    await expect(ownerPage.getByLabel("Edit Milk")).not.toBeVisible();
  } finally {
    await ownerContext.close();
    await collabContext.close();
  }
});

test("a failed fresh-data fetch on reconnect never syncs against stale cached data", async ({
  browser,
  ctx,
}, testInfo) => {
  testInfo.slow();

  const ownerContext = await browser.newContext({ baseURL });
  const collabContext = await browser.newContext({ baseURL });
  try {
    const ownerPage = await ownerContext.newPage();
    const collabPage = await collabContext.newPage();

    await login(ownerPage, ctx.ownerEmail);
    await login(collabPage, ctx.collabEmail);

    await openList(ownerPage, "shopping");

    await ownerContext.setOffline(true);
    await expect(ownerPage.getByText("Offline", { exact: true })).toBeVisible();
    await ownerPage.getByRole("button", { name: "Delete Milk" }).click();
    await expect(ownerPage.getByLabel("Edit Milk")).not.toBeVisible({ timeout: 10_000 });

    await openList(collabPage, "shopping");
    await collabPage.getByLabel("New item").fill("Margarine");
    await collabPage.getByRole("button", { name: "Add" }).click();
    await expect(collabPage.getByLabel("Edit Margarine")).toBeVisible({ timeout: 10_000 });

    // Data fetches keep failing for a moment after reconnecting, as they can
    // while the connection settles, and the saved copy predates
    // Margarine. Syncing against that would delete it.
    let failedFetches = 0;
    let failUntil = Number.POSITIVE_INFINITY;
    await ownerPage.route(app.requests.listPreload, async (route) => {
      if (route.request().method() === "GET" && Date.now() < failUntil) {
        failedFetches += 1;
        await route.abort("internetdisconnected");
        return;
      }
      await route.continue();
    });

    const syncSubmitted = ownerPage.waitForResponse(isPost(shoppingReplay));
    failUntil = Date.now() + 1_500;
    await ownerContext.setOffline(false);
    await syncSubmitted;
    expect(failedFetches).toBeGreaterThan(0);
    await ownerPage.unroute(app.requests.listPreload);

    await openList(ownerPage, "shopping");
    await expect(ownerPage.getByLabel("Edit Margarine")).toBeVisible();
    await expect(ownerPage.getByLabel("Edit Milk")).not.toBeVisible();
  } finally {
    await ownerContext.close();
    await collabContext.close();
  }
});

// A backgrounded tab misses broadcasts, so it showed a list without another
// device's item until something refetched it.
test("coming back to the app refetches the list, so an add keeps items added elsewhere", async ({
  browser,
  ctx,
}, testInfo) => {
  testInfo.slow();

  const ownerContext = await browser.newContext({ baseURL });
  const collabContext = await browser.newContext({ baseURL });
  try {
    const ownerPage = await ownerContext.newPage();
    const collabPage = await collabContext.newPage();

    await login(ownerPage, ctx.ownerEmail);
    await login(collabPage, ctx.collabEmail);

    // The owner's realtime connection never opens, as for a suspended tab.
    await ownerPage.routeWebSocket(/\/realtime\//, () => {});
    await openList(ownerPage, "shopping");

    await openList(collabPage, "shopping");
    await collabPage.getByLabel("New item").fill("Margarine");
    await collabPage.getByRole("button", { name: "Add" }).click();
    await expect(collabPage.getByLabel("Edit Margarine").first()).toBeVisible();

    await expect(ownerPage.getByLabel("Edit Margarine")).not.toBeVisible();

    // Headless pages are always visible, so stage the hide/show.
    await ownerPage.evaluate(() => {
      const setVisibility = (state: DocumentVisibilityState) => {
        Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      };
      setVisibility("hidden");
      setVisibility("visible");
    });
    await expect(ownerPage.getByLabel("Edit Margarine").first()).toBeVisible();

    await ownerPage.getByLabel("New item").fill("Bread");
    await ownerPage.getByRole("button", { name: "Add" }).click();
    await expect(ownerPage.getByLabel("Edit Bread").first()).toBeVisible();

    await openList(collabPage, "shopping");
    await expect(collabPage.getByLabel("Edit Bread").first()).toBeVisible();
    await expect(collabPage.getByLabel("Edit Margarine").first()).toBeVisible();
  } finally {
    await ownerContext.close();
    await collabContext.close();
  }
});

test("a realtime reconnect refetches the list, so broadcasts missed meanwhile aren't lost", async ({
  browser,
  ctx,
}, testInfo) => {
  testInfo.slow();

  const ownerContext = await browser.newContext({ baseURL });
  const collabContext = await browser.newContext({ baseURL });
  try {
    const ownerPage = await ownerContext.newPage();
    const collabPage = await collabContext.newPage();

    await login(ownerPage, ctx.ownerEmail);
    await login(collabPage, ctx.collabEmail);

    // Proxy the owner's realtime socket so the test can drop what the server
    // sends and then cut the connection.
    let dropIncoming = false;
    let listJoins = 0;
    const sockets: Array<{ close: () => Promise<void> }> = [];
    await ownerPage.routeWebSocket(/\/realtime\//, (ws) => {
      const server = ws.connectToServer();
      server.onMessage((message) => {
        if (dropIncoming) return;
        // Phoenix v2 frames: [join_ref, ref, topic, event, payload].
        const [, , topic, event] = JSON.parse(String(message)) as unknown[];
        if (event === "phx_reply" && String(topic).includes("list-")) listJoins += 1;
        ws.send(message);
      });
      sockets.push(ws);
    });
    await openList(ownerPage, "shopping");
    // Only start dropping once the channel has joined, so the reconnect
    // below is a genuine rejoin.
    await expect.poll(() => listJoins).toBeGreaterThan(0);

    dropIncoming = true;
    await openList(collabPage, "shopping");
    await collabPage.getByLabel("New item").fill("Margarine");
    await collabPage.getByRole("button", { name: "Add" }).click();
    await expect(collabPage.getByLabel("Edit Margarine").first()).toBeVisible();
    await expect(ownerPage.getByLabel("Edit Margarine")).not.toBeVisible();

    const socketsBefore = sockets.length;
    dropIncoming = false;
    await sockets.at(-1)?.close();
    await expect.poll(() => sockets.length).toBeGreaterThan(socketsBefore);

    await expect(ownerPage.getByLabel("Edit Margarine").first()).toBeVisible({ timeout: 15_000 });
  } finally {
    await ownerContext.close();
    await collabContext.close();
  }
});

/**
 * Opens the shopping list for the owner with realtime blocked (as for a
 * backgrounded tab that missed broadcasts), then has the collaborator add
 * Margarine, which the owner's page never shows.
 */
async function withStaleOwnerList(
  browser: Browser,
  ctx: TestContext,
  run: (pages: { ownerPage: Page; collabPage: Page }) => Promise<void>,
) {
  const ownerContext = await browser.newContext({ baseURL });
  const collabContext = await browser.newContext({ baseURL });
  try {
    const ownerPage = await ownerContext.newPage();
    const collabPage = await collabContext.newPage();
    await login(ownerPage, ctx.ownerEmail);
    await login(collabPage, ctx.collabEmail);

    await ownerPage.routeWebSocket(/\/realtime\//, () => {});
    await openList(ownerPage, "shopping");

    await openList(collabPage, "shopping");
    await collabPage.getByLabel("New item").fill("Margarine");
    await collabPage.getByRole("button", { name: "Add" }).click();
    await expect(collabPage.getByLabel("Edit Margarine").first()).toBeVisible();
    await expect(ownerPage.getByLabel("Edit Margarine")).not.toBeVisible();

    await run({ ownerPage, collabPage });
  } finally {
    await ownerContext.close();
    await collabContext.close();
  }
}

// mutate_list used to delete every row missing from the submitted items[],
// so any submit from a list that hadn't seen another device's item deleted it.
test("an add from a stale list keeps items it hasn't seen", async ({ browser, ctx }) => {
  await withStaleOwnerList(browser, ctx, async ({ ownerPage, collabPage }) => {
    await ownerPage.getByLabel("New item").fill("Bread rolls");
    await ownerPage.getByRole("button", { name: "Add" }).click();
    await expect(ownerPage.getByLabel("Edit Bread rolls").first()).toBeVisible();

    await openList(collabPage, "shopping");
    await expect(collabPage.getByLabel("Edit Bread rolls").first()).toBeVisible();
    await expect(collabPage.getByLabel("Edit Margarine").first()).toBeVisible();
  });
});

test("a delete from a stale list deletes only that item", async ({ browser, ctx }) => {
  await withStaleOwnerList(browser, ctx, async ({ ownerPage, collabPage }) => {
    const deleted = ownerPage.waitForResponse(isPost(shoppingData));
    await ownerPage.getByRole("button", { name: "Delete Milk" }).click();
    await deleted;

    await openList(collabPage, "shopping");
    await expect(collabPage.getByLabel("Edit Margarine").first()).toBeVisible();
    await expect(collabPage.getByLabel("Edit Milk")).not.toBeVisible();
  });
});

/** Edits an item through its dialog, and waits for the save. */
async function editItem(page: Page, item: string, value: string) {
  await page.getByRole("button", { name: `Edit ${item}`, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit item" });
  await dialog.getByLabel("Item").fill(value);
  const saved = page.waitForResponse(isPost(shoppingData));
  await dialog.getByRole("button", { name: "Save" }).click();
  await saved;
}

// Every save sends every row, so mutate_list used to put back text and
// positions that others had changed since the page loaded.
test("saves from a stale list keep another member's edit", async ({ browser, ctx }) => {
  await withStaleOwnerList(browser, ctx, async ({ ownerPage, collabPage }) => {
    await editItem(collabPage, "Milk", "Oat milk");

    await ownerPage.getByLabel("New item").fill("Bread rolls");
    await ownerPage.getByRole("button", { name: "Add" }).click();
    await expect(ownerPage.getByLabel("Edit Bread rolls").first()).toBeVisible();
    // The save's answer brings the owner's list up to date.
    await expect(ownerPage.getByLabel("Edit Oat milk")).toBeVisible();

    // Later saves are based on that answer.
    await ownerPage.getByLabel("New item").fill("Jam");
    await ownerPage.getByRole("button", { name: "Add" }).click();
    await expect(ownerPage.getByLabel("Edit Jam").first()).toBeVisible();
    const deleted = ownerPage.waitForResponse(isPost(shoppingData));
    await ownerPage.getByRole("button", { name: "Delete Eggs" }).click();
    await deleted;

    await openList(collabPage, "shopping");
    for (const item of ["Oat milk", "Margarine", "Bread rolls", "Jam"]) {
      await expect(collabPage.getByLabel(`Edit ${item}`, { exact: true })).toHaveCount(1);
    }
    for (const item of ["Milk", "Eggs"]) {
      await expect(collabPage.getByLabel(`Edit ${item}`, { exact: true })).toHaveCount(0);
    }
  });
});

test("an edit from a stale list keeps another member's edit to a different item", async ({
  browser,
  ctx,
}) => {
  await withStaleOwnerList(browser, ctx, async ({ ownerPage, collabPage }) => {
    await editItem(collabPage, "Milk", "Oat milk");
    await editItem(ownerPage, "Bread", "Rye bread");

    await openList(collabPage, "shopping");
    await expect(collabPage.getByLabel("Edit Rye bread")).toBeVisible();
    await expect(collabPage.getByLabel("Edit Oat milk")).toBeVisible();
  });
});

test("an add from a stale list keeps another member's order", async ({ browser, ctx }) => {
  await withStaleOwnerList(browser, ctx, async ({ ownerPage, collabPage }) => {
    const editLabels = () =>
      collabPage
        .getByRole("button", { name: /^Edit / })
        .evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label")));

    const grouped = collabPage.waitForResponse(isPost(shoppingData));
    await collabPage.getByRole("button", { name: "Group" }).click();
    await grouped;
    const order = await editLabels();
    expect(order.at(-1)).toBe("Edit Toilet roll");

    await ownerPage.getByLabel("New item").fill("Bread rolls");
    await ownerPage.getByRole("button", { name: "Add" }).click();
    await expect(ownerPage.getByLabel("Edit Bread rolls").first()).toBeVisible();

    await openList(collabPage, "shopping");
    await expect.poll(editLabels).toEqual([...order, "Edit Bread rolls"]);
  });
});

// A page from an older build doesn't send what it was showing, so the server
// can't tell what it changed and writes every row, as it always did.
test("a submission without what the page was showing still saves", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");
  await page.locator('input[name="seen"]').evaluate((input) => input.remove());

  await editItem(page, "Milk", "Oat milk");

  await openList(page, "shopping");
  await expect(page.getByLabel("Edit Oat milk")).toBeVisible();
  await expect(page.getByLabel("Edit Bread")).toBeVisible();
});

// A page from an older build has no explicitDeletes field, so the server
// still infers its deletions from what items[] leaves out.
test("a submission without explicitDeletes still deletes what it leaves out", async ({
  page,
  ctx,
}) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");
  await page.locator('input[name="explicitDeletes"]').evaluate((input) => input.remove());

  const deleted = page.waitForResponse(isPost(shoppingData));
  await page.getByRole("button", { name: "Delete Milk" }).click();
  await deleted;

  await openList(page, "shopping");
  await expect(page.getByLabel("Edit Milk")).not.toBeVisible();
  await expect(page.getByLabel("Edit Bread")).toBeVisible();
});

test("own changes do not trigger the updated-by-another-user notification", async ({
  browser,
  ctx,
}) => {
  const ownerContext = await browser.newContext({ baseURL });
  const collabContext = await browser.newContext({ baseURL });
  try {
    const ownerPage = await ownerContext.newPage();
    const collabPage = await collabContext.newPage();

    await login(ownerPage, ctx.ownerEmail);
    await login(collabPage, ctx.collabEmail);

    await openList(ownerPage, "shopping");
    const collabJoins = await trackListChannelJoins(collabPage);
    await openList(collabPage, "shopping");
    await expect.poll(collabJoins).toBeGreaterThan(0);

    await ownerPage.getByLabel("New item").fill("Margarine");
    await ownerPage.getByRole("button", { name: "Add" }).click();

    // Anchor timing on actual broadcast delivery: the collaborator sees it...
    // The panel shows only the newest notification, and the service
    // worker's "Offline support ready" can land on top; it clears itself
    // after AUTO_DISMISS_MS (5s), so wait past that.
    await expect(collabPage.getByText("List updated by another user")).toBeVisible({
      timeout: 10_000,
    });
    // ...while the owner — whose clientId matches the broadcast — must not.
    await expect(ownerPage.getByText("List updated by another user")).not.toBeVisible();
  } finally {
    await ownerContext.close();
    await collabContext.close();
  }
});

test("item added by collaborator appears as unread for owner on home page", async ({
  browser,
  ctx,
}) => {
  const ownerContext = await browser.newContext({ baseURL });
  const collabContext = await browser.newContext({ baseURL });
  try {
    const ownerPage = await ownerContext.newPage();
    const collabPage = await collabContext.newPage();

    await login(ownerPage, ctx.ownerEmail);
    await login(collabPage, ctx.collabEmail);

    // Owner opens the list — records viewed_at covering all current items
    await openList(ownerPage, "shopping");
    await expect(ownerPage.getByLabel("Edit Milk")).toBeVisible();

    // Owner goes back home — no unread badge because viewed_at > all item timestamps
    await ownerPage.goto("/");
    await expect(ownerPage.getByText(/unread/)).not.toBeVisible();

    // Collab adds a new item to the same list
    await openList(collabPage, "shopping");
    await collabPage.getByLabel("New item").fill("Margarine");
    await collabPage.getByRole("button", { name: "Add" }).click();
    await expect(collabPage.getByLabel("Edit Margarine")).toBeVisible();

    // Owner refreshes home — the new item's updated_at is after owner's viewed_at
    await ownerPage.reload();
    await expect(ownerPage.getByText("1 unread")).toBeVisible();
  } finally {
    await ownerContext.close();
    await collabContext.close();
  }
});

test("home's counts change as others add items, and so does a list opened from there", async ({
  browser,
  ctx,
}) => {
  const ownerContext = await browser.newContext({ baseURL });
  const collabContext = await browser.newContext({ baseURL });
  try {
    const ownerPage = await ownerContext.newPage();
    const collabPage = await collabContext.newPage();
    await login(ownerPage, ctx.ownerEmail);
    await login(collabPage, ctx.collabEmail);
    await openList(collabPage, "shopping");
    async function collabAdds(item: string) {
      await collabPage.getByLabel("New item").fill(item);
      await collabPage.getByRole("button", { name: "Add" }).click();
      await expect(collabPage.getByLabel(`Edit ${item}`)).toBeVisible();
    }

    await openList(ownerPage, "shopping");
    const joins = await trackListChannelJoins(ownerPage);
    await ownerPage.goto("/");
    await expect.poll(joins).toBe(2);
    await expect(ownerPage.getByText(/unread/)).not.toBeVisible();

    await collabAdds("Margarine");
    await expect(ownerPage.getByText("1 unread")).toBeVisible();
    await expect(ownerPage.getByText("31 items")).toBeVisible();

    // The list takes over home's channel, and home takes it back.
    await ownerPage.getByRole("link", { name: "Shopping" }).click();
    await expect(ownerPage.getByLabel("Edit Margarine")).toBeVisible();
    // Past the time a channel nobody wanted would have been closed.
    await ownerPage.waitForTimeout(2_500);
    await collabAdds("Pickles");
    await expect(ownerPage.getByLabel("Edit Pickles")).toBeVisible();

    await ownerPage.getByRole("link", { name: "Back to index" }).click();
    await expect(ownerPage.getByLabel("New list")).toBeVisible();
    await ownerPage.waitForTimeout(2_500);
    await collabAdds("Olives");
    await expect(ownerPage.getByText("33 items")).toBeVisible();
  } finally {
    await ownerContext.close();
    await collabContext.close();
  }
});

// The rows below a deleted one move up. That's not news to anyone else.
test("deleting an item leaves the rest read for other members", async ({ browser, ctx }) => {
  const ownerContext = await browser.newContext({ baseURL });
  const collabContext = await browser.newContext({ baseURL });
  try {
    const ownerPage = await ownerContext.newPage();
    const collabPage = await collabContext.newPage();
    await login(ownerPage, ctx.ownerEmail);
    await login(collabPage, ctx.collabEmail);

    await openList(collabPage, "shopping");
    await collabPage.goto("/");
    const shoppingRow = collabPage
      .locator("li")
      .filter({ has: collabPage.getByRole("link", { name: "Shopping", exact: true }) });
    await expect(shoppingRow).toBeVisible();
    await expect(shoppingRow.getByText(/unread/)).not.toBeVisible();

    await openList(ownerPage, "shopping");
    const deleted = ownerPage.waitForResponse(isPost(shoppingData));
    await ownerPage.getByRole("button", { name: "Delete Milk" }).click();
    await deleted;

    // The total shows the server's answer has replaced home's saved copy.
    await collabPage.reload();
    await expect(shoppingRow).toContainText("29");
    await expect(shoppingRow.getByText(/unread/)).not.toBeVisible();
  } finally {
    await ownerContext.close();
    await collabContext.close();
  }
});

test("new item is marked in the list since last opening", async ({ browser, ctx }) => {
  const ownerContext = await browser.newContext({ baseURL });
  const collabContext = await browser.newContext({ baseURL });
  try {
    const ownerPage = await ownerContext.newPage();
    const collabPage = await collabContext.newPage();

    await login(ownerPage, ctx.ownerEmail);
    await login(collabPage, ctx.collabEmail);

    await openList(ownerPage, "shopping");
    await expect(ownerPage.getByLabel("Edit Milk")).toBeVisible();

    await ownerPage.goto("/");
    await expect(ownerPage.getByText(/unread/)).not.toBeVisible();

    await openList(collabPage, "shopping");
    await collabPage.getByLabel("New item").fill("Margarine");
    await collabPage.getByRole("button", { name: "Add" }).click();
    await expect(collabPage.getByLabel("Edit Margarine")).toBeVisible();

    // The realtime channel's first join refetches the list, after the open
    // has recorded the view. The markers must outlast that refetch.
    const joinRefetch = ownerPage.waitForResponse(isGet(shoppingData));
    await openList(ownerPage, "shopping");
    await (await joinRefetch).finished();
    // Let React render what the refetch returned.
    await ownerPage.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    await expect(
      ownerPage
        .locator('[data-new="true"]')
        .filter({ has: ownerPage.getByLabel("Edit Margarine") }),
    ).toHaveCount(1);
    await expect(
      ownerPage.locator('[data-new="true"]').filter({ has: ownerPage.getByLabel("Edit Milk") }),
    ).toHaveCount(0);
  } finally {
    await ownerContext.close();
    await collabContext.close();
  }
});

test("collab sees real-time update when owner adds an item", async ({ browser, ctx }) => {
  // Two isolated browser contexts simulate two separate users
  const ownerContext = await browser.newContext({ baseURL });
  const collabContext = await browser.newContext({ baseURL });
  try {
    const ownerPage = await ownerContext.newPage();
    const collabPage = await collabContext.newPage();

    await login(ownerPage, ctx.ownerEmail);
    await login(collabPage, ctx.collabEmail);

    // Both navigate to the owner's Shopping list (collab is a member)
    await openList(ownerPage, "shopping");
    const collabJoins = await trackListChannelJoins(collabPage);
    await openList(collabPage, "shopping");
    await expect.poll(collabJoins).toBeGreaterThan(0);

    // Owner adds a new item
    await ownerPage.getByLabel("New item").fill("Margarine");
    await ownerPage.getByRole("button", { name: "Add" }).click();

    // Collab should receive the broadcast and see the notification
    // The panel shows only the newest notification, and the service
    // worker's "Offline support ready" can land on top; it clears itself
    // after AUTO_DISMISS_MS (5s), so wait past that.
    await expect(collabPage.getByText("List updated by another user")).toBeVisible({
      timeout: 10_000,
    });
    // And the new item should appear after revalidation
    await expect(collabPage.getByLabel("Edit Margarine")).toBeVisible();
  } finally {
    await ownerContext.close();
    await collabContext.close();
  }
});

test("dragging an item keeps an edit to another that's still being saved", async ({
  page,
  ctx,
}) => {
  await login(page, ctx.ownerEmail);
  await openList(page, "shopping");

  // The edit's save is never answered, so only the form has the new value.
  const saves: string[] = [];
  await page.route(shoppingData, async (route, request) => {
    if (request.method() !== "POST") return route.continue();
    saves.push(request.postData() ?? "");
    if (saves.length > 1) await route.continue();
  });
  await page.getByLabel("Edit Bread").click();
  await page.getByRole("dialog").getByLabel("Item").fill("Rye bread");
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  await expect.poll(() => saves.length).toBe(1);

  // Past the edited item, so that it moves too.
  const from = await page.getByLabel("Reorder Eggs").boundingBox();
  const to = await page
    .getByLabel("Reorder Rye bread")
    .or(page.getByLabel("Reorder Bread"))
    .boundingBox();
  if (!from || !to) throw new Error("Unable to determine drag handle positions");
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2 - 20, { steps: 25 });
  await page.mouse.up();

  await expect.poll(() => saves.length).toBe(2);
  expect(saves[1]).toMatch(/Rye(\+|%20| )bread/);
});

test("reordering items does not create unread or new markers for self", async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);

  let releaseReorderRequest = () => {};
  const reorderRequestBlocked = new Promise<void>((resolve) => {
    releaseReorderRequest = resolve;
  });

  await page.route("**/lists/shopping", async (route) => {
    if (route.request().method() === "POST") {
      await reorderRequestBlocked;
    }

    await route.continue();
  });

  // Open once to establish viewed_at for existing items.
  await openList(page, "shopping");
  await expect(page.getByLabel("Edit Milk")).toBeVisible();

  // Go home and open again so no pre-existing items are marked new.
  await page.goto("/");
  await openList(page, "shopping");

  const getEditOrder = async () =>
    page
      .locator('button[aria-label^="Edit "]')
      .evaluateAll((elements) =>
        elements.map((element) => element.getAttribute("aria-label") ?? "").filter(Boolean),
      );

  // Guard against the selector silently matching nothing again: each row has
  // an "Edit <value>" button. Poll, since an app may render the rows only
  // once its data has loaded on the client.
  await expect
    .poll(getEditOrder)
    .toEqual([
      "Edit Milk",
      "Edit Bread",
      "Edit Eggs",
      "Edit Butter",
      "Edit Cheese",
      "Edit Bananas",
      "Edit Apples",
      "Edit Yogurt",
      "Edit Orange juice",
      "Edit Coffee",
      "Edit Tea",
      "Edit Sugar",
      "Edit Rice",
      "Edit Pasta",
      "Edit Tomatoes",
      "Edit Onions",
      "Edit Garlic",
      "Edit Potatoes",
      "Edit Carrots",
      "Edit Chicken",
      "Edit Olive oil",
      "Edit Flour",
      "Edit Cereal",
      "Edit Peanut butter",
      "Edit Honey",
      "Edit Lettuce",
      "Edit Cucumber",
      "Edit Peppers",
      "Edit Washing-up liquid",
      "Edit Toilet roll",
    ]);

  // Drag-and-drop can be timing-sensitive in CI; retry a few times.
  let reordered = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const fromHandle = page.getByLabel("Reorder Milk");
    const toHandle = page.getByLabel("Reorder Eggs");

    const fromBox = await fromHandle.boundingBox();
    const toBox = await toHandle.boundingBox();
    if (!fromBox || !toBox) {
      throw new Error("Unable to determine drag handle positions for reorder");
    }

    await page.mouse.move(fromBox.x + fromBox.width / 2, fromBox.y + fromBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(toBox.x + toBox.width / 2, toBox.y + toBox.height / 2 + 20, {
      steps: 25,
    });
    await page.mouse.up();

    // Give the pointer-up reorder submit/revalidation a moment in CI.
    await page.waitForTimeout(200);

    const order = await getEditOrder();
    if (order[0] !== "Edit Milk") {
      reordered = true;
      break;
    }
  }

  expect(reordered).toBe(true);

  await expect
    .poll(async () => (await getEditOrder())[0], { timeout: 2_000 })
    .not.toBe("Edit Milk");

  releaseReorderRequest();
  await page.unroute("**/lists/shopping");

  await page.goto("/");
  const shoppingRow = page
    .locator("li")
    .filter({ has: page.getByRole("link", { name: "Shopping", exact: true }) });
  await expect(shoppingRow.getByText(/unread/)).not.toBeVisible();

  await openList(page, "shopping");
  await expect(
    page.locator('[data-new="true"]').filter({ has: page.getByLabel("Edit Milk") }),
  ).toHaveCount(0);
});

test("list page matches its snapshot", { tag: "@visual" }, async ({ page, ctx }) => {
  await login(page, ctx.ownerEmail);
  await page.goto(listPath("shopping"));
  await expectPageSnapshot(page, "list");
});
