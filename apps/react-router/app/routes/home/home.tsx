import { useForm } from "@conform-to/react/future";
import { Suspense, use, useEffect, useEffectEvent, useState } from "react";
import {
  href,
  type MetaFunction,
  Outlet,
  Form as RouterForm,
  useRevalidator,
  useRouteError,
  useSubmit,
  useNavigation,
} from "react-router";
import { dismissNotification, OFFLINE_NOTIFICATION, toast } from "~/lib/toast";

import { Actions } from "~/components/actions/actions";
import { Link } from "~/components/link/link";
import { BrushIcon, PowerIcon } from "~/components/icon/icons";
import { Button } from "~/components/button/button";
import { ColorSchemeToggle } from "~/components/color-scheme/color-scheme";
import { SUBMIT_ACTION, useIsSubmitting } from "~/components/button/use-is-submitting";
import { ErrorState } from "~/components/error-state/error-state";
import { ActionLabel, PageHeader } from "~/components/page-header/page-header";
import { useIsOnline } from "~/components/online-status/online-status";
import { ScrollArea } from "~/components/scroll-area/scroll-area";
import { StartupStatus } from "~/components/startup-status/startup-status";
import { VisuallyHidden } from "~/components/visually-hidden/visually-hidden";
import { sendHomeQueue } from "~/lib/home-queue.client";
import { listQueuedMutations } from "~/lib/offline-store.client";
import { useListChanges } from "~/lib/use-list-changes";

import type { Route } from "./+types/home";
import * as styles from "./home.css";
import { type ListItem, zCreate } from "./home.schema";

export { action, loader } from "./home.server";
export { clientAction } from "./client-action";
import { clientLoader, Revalidator } from "./client-cache";
import { Spinner } from "~/components/spinner/spinner";
import { Lists, PendingSignUps } from "./components";
import { preloadLists } from "./preload-lists.client";

export { clientLoader };

export const meta: MetaFunction = () => {
  return [
    { title: "Home | Shorpin" },
    { name: "description", content: "We got lists, they’re multiplying" },
  ];
};

export const handle = {
  breadcrumb: {
    label: "Home",
  },
};

export function HydrateFallback() {
  return (
    <div className={styles.hydrateFallback}>
      <StartupStatus fetchingLabel="Fetching your lists…" />
    </div>
  );
}

clientLoader.hydrate = true;

/**
 * Saves every list for offline use in the background, once home's own data
 * has settled ("stale" means a revalidation is about to follow).
 */
function PreloadLists({
  userId,
  updatedKeyPromise,
  revalidatePromise,
}: {
  userId: string;
  updatedKeyPromise: Promise<number>;
  revalidatePromise: Promise<unknown>;
}) {
  const isOnline = useIsOnline();
  const updatedKey = use(updatedKeyPromise);
  // Home's own snapshot is saved by the time this resolves, which saving the
  // lists relies on. "stale" makes home load again, but with the same key.
  use(revalidatePromise);

  useEffect(
    function preloadListsInBackground() {
      if (!isOnline) return;
      const controller = new AbortController();
      void preloadLists({ userId, updatedKey, signal: controller.signal });
      return () => controller.abort();
    },
    [isOnline, updatedKey, userId],
  );

  return null;
}

/** Every list joins its channel at about the same time: one refresh will do. */
const REFRESH_DELAY_MS = 250;

/** Refreshes the counts when a list's items change, here or anywhere else. */
function LiveCounts({ listsPromise }: { listsPromise: Promise<ListItem[]> }) {
  const lists = use(listsPromise);
  const { revalidate } = useRevalidator();
  // Refreshing restarts a navigation that's under way. Opening a list records
  // the view, so asking for it twice would lose which of its items are new.
  const isIdle = useNavigation().state === "idle";
  const [isOutdated, setIsOutdated] = useState(false);

  const refresh = useEffectEvent(() => {
    setIsOutdated(false);
    void revalidate();
  });

  useEffect(
    function refreshSoon() {
      if (!isOutdated || !isIdle) return;
      const timer = setTimeout(() => refresh(), REFRESH_DELAY_MS);
      return () => clearTimeout(timer);
    },
    [isOutdated, isIdle],
  );

  const markOutdated = () => setIsOutdated(true);

  useListChanges(
    // One created offline doesn't exist anywhere else yet.
    lists.filter(({ pending }) => !pending).map(({ id }) => id),
    { onChanged: markOutdated, onMissed: markOutdated },
  );

  return null;
}

export default function Index({ loaderData, actionData }: Route.ComponentProps) {
  const submit = useSubmit();
  const { form, fields } = useForm(zCreate, {
    lastResult: actionData,
    shouldValidate: "onBlur",
    shouldRevalidate: "onInput",
    // Names the new list's id here rather than in a hidden input, so every
    // submission gets its own, including a second try after an error.
    onSubmit(event) {
      const { submitter } = event.nativeEvent as SubmitEvent;
      const formData = new FormData(event.currentTarget, submitter);
      event.preventDefault();
      formData.set(fields.newListId.name, crypto.randomUUID());
      void submit(formData, { method: "POST" });
    },
  });

  const isAddingList = useIsSubmitting("add-list");
  const { revalidate } = useRevalidator();

  // Wrapped in useEffectEvent so it can be called from two triggers below:
  // the online transition (the common case) and once on mount (covers a
  // queue left behind by a stale-session redirect mid-sync — see
  // isSuccessfulReplay — where no further online/offline transition occurs
  // once the user re-authenticates and comes back).
  const syncPendingQueue = useEffectEvent(async () => {
    // Checked before sending, not by it: when another tab or the service
    // worker sends the queue first, this page still has to show the result.
    const queued = await listQueuedMutations("home");
    if (queued.length === 0) return;

    toast.success("Back online - syncing changes");

    if (await sendHomeQueue()) {
      dismissNotification(OFFLINE_NOTIFICATION);
      revalidate();
    }
  });

  const isOnline = useIsOnline({
    onOnline: () => {
      void syncPendingQueue();
    },
  });

  useEffect(() => {
    if (isOnline) void syncPendingQueue();
    // Mount-only: retries whatever's already queued, regardless of how it
    // got left there. Online/offline transitions are covered by onOnline
    // above.
  }, []);

  return (
    <>
      <PageHeader
        actions={[
          <Suspense key="sign-ups" fallback={null}>
            <Revalidator data={loaderData.revalidatePromise} />
            <PreloadLists
              userId={loaderData.userId}
              updatedKeyPromise={loaderData.updatedKey}
              revalidatePromise={loaderData.revalidatePromise}
            />
            <LiveCounts listsPromise={loaderData.lists} />
            <PendingSignUps countPromise={loaderData.waitlistCount} />
          </Suspense>,
          <RouterForm key="sign-out" method="POST" action={href("/logout")}>
            <Button type="submit">
              <PowerIcon />
              <ActionLabel>Sign out</ActionLabel>
            </Button>
          </RouterForm>,
        ]}
      />
      <ScrollArea>
        <nav className={styles.listWrapper}>
          <Suspense fallback={<Spinner />}>
            <Lists
              listsPromise={loaderData.lists}
              userId={loaderData.userId}
              defaultListId={loaderData.defaultListId}
            />
          </Suspense>{" "}
        </nav>
      </ScrollArea>

      <Actions>
        <div className={styles.actions}>
          <RouterForm {...form.props} method="POST" className={styles.addListForm}>
            {form.errors?.map((error, i) => (
              <p key={i} className={styles.formError}>
                {error}
              </p>
            ))}
            <div className={styles.newList}>
              <VisuallyHidden>
                <label htmlFor={fields["new-list"].id}>New list</label>
              </VisuallyHidden>
              <input
                name={fields["new-list"].name}
                id={fields["new-list"].id}
                autoComplete="off"
                className={styles.newListInput}
              />

              <Button
                type="submit"
                name={SUBMIT_ACTION}
                value="add-list"
                isSubmitting={isAddingList}
                variant="solid"
              >
                Add
              </Button>
            </div>
          </RouterForm>
          <div className={styles.appearance}>
            <Link variant="outline" to={href("/style")}>
              <BrushIcon />
              Style
            </Link>
            <ColorSchemeToggle />
          </div>
        </div>
      </Actions>
      <Outlet />
    </>
  );
}

export function ErrorBoundary() {
  const error = useRouteError();

  return <ErrorState error={error} />;
}
