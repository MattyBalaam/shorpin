// PR previews (APP_MODE=preview): Supabase calls are answered by the same
// in-memory mock `pnpm dev` runs as a separate server, so a preview needs no
// per-PR setup. Only a preview signed in to the test project (backend.ts)
// reaches a real one.
// Data lives until the container restarts. Imported only in preview mode.
// msw is a dev dependency, so it comes through the preview-mocks bundle too.
import { mocks } from "./mocks.ts";
import { canChooseBackend, supabaseConfig } from "./backend.ts";

const { http, passthrough, setupServer } = mocks;

// The mock handlers match any host (`*/rest/v1/…`), so a preview signed in
// to the test project (backend.ts) would get mock answers. MSW uses the
// first matching handler, so this one, listed first, sends everything for
// the test project to the real Supabase.
const testProjectPassthrough = canChooseBackend
  ? [http.all(`${supabaseConfig("test").url}/*`, () => passthrough())]
  : [];

export async function startPreviewBackend() {
  const { handlers, seed, waitlist } = mocks;
  setupServer(...testProjectPassthrough, ...handlers).listen({ onUnhandledFrame: "bypass" });
  await seed();
  await waitlist.create({
    id: "preview-waitlist-demo",
    email: "demo-pending@test.com",
    first_name: "Demo",
    last_name: "User",
    created_at: new Date().toISOString(),
  });
  console.log(
    canChooseBackend
      ? "Preview mode: Supabase is the in-memory mock, or the test project if chosen at login"
      : "Preview mode: Supabase is the in-memory mock",
  );
}
