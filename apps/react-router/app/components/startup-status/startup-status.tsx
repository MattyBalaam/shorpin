import { useEffect, useState } from "react";
import { Spinner } from "~/components/spinner/spinner";
import { updatingLabelScript } from "~/lib/build";
import * as styles from "./startup-status.css";

/**
 * A spinner that says what a page load is waiting for. Until it hydrates
 * that's the app's scripts; after that, the route's clientLoader.
 */
export function StartupStatus({ fetchingLabel }: { fetchingLabel: string }) {
  const [hydrated, setHydrated] = useState(false);

  useEffect(function markHydrated() {
    setHydrated(true);
  }, []);

  return (
    <div role="status" className={styles.status}>
      <Spinner />
      {/* The script may have changed the text before hydration. */}
      <span className={styles.label} suppressHydrationWarning>
        {hydrated ? fetchingLabel : "Starting app…"}
      </span>
      <script dangerouslySetInnerHTML={{ __html: updatingLabelScript("Updating app…") }} />
    </div>
  );
}
