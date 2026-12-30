import { Spinner } from "~/components/spinner/spinner";
import { updatingLabelScript } from "~/lib/build";
import * as styles from "./startup-status.css";

/**
 * A spinner that says what a page load is waiting for. Until it hydrates
 * that's the app's scripts; after that, the route's clientLoader.
 */
export function StartupStatus({ fetchingLabel }: { fetchingLabel: string }) {
  return (
    <div role="status" className={styles.status}>
      <Spinner />
      {/* The script may change the text before hydration; the ref does on hydration. */}
      <span
        className={styles.label}
        ref={(label) => {
          if (label) label.textContent = fetchingLabel;
        }}
        suppressHydrationWarning
      >
        Starting app…
      </span>
      <script dangerouslySetInnerHTML={{ __html: updatingLabelScript("Updating app…") }} />
    </div>
  );
}
