/** The commit this bundle was built from: the page's own in the browser, the live one on the server. */
export const BUILD_HASH = import.meta.env.VITE_GIT_HASH ?? "unknown";

const LAST_BUILD_KEY = "shorpin-last-build";

/** Remembers that this build has run on this device (see updatingLabelScript). */
export function rememberBuild() {
  localStorage.setItem(LAST_BUILD_KEY, BUILD_HASH);
}

/**
 * Inline script that relabels the element before it when the page comes from
 * a different build than the last one to run here, so its scripts are being
 * downloaded. Inline because it has to run before those arrive.
 */
export function updatingLabelScript(label: string) {
  return `{
    const last = localStorage.getItem(${JSON.stringify(LAST_BUILD_KEY)});
    if (navigator.onLine && last && last !== ${JSON.stringify(BUILD_HASH)}) {
      document.currentScript.previousElementSibling.textContent = ${JSON.stringify(label)};
    }
  }`;
}
