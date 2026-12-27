// Which Supabase a build talks to. Most builds have one, baked in from
// VITE_SUPABASE_*. Preview builds (`pnpm build:preview`, Coolify PR previews)
// can have two: the in-process MSW mock (VITE_SUPABASE_* from .env.preview)
// and, when VITE_TEST_SUPABASE_* are set at build time, the e2e test project.
// The login page picks one and stores it in the BACKEND_COOKIE cookie, which
// the server client (supabase.server.ts) and the realtime client
// (supabase.client.ts) both read. Other builds drop the test branch.

import {
  DEFAULT_MOCK_SPEED,
  type MockSpeed,
  mockSpeeds,
  parseMockSpeed,
} from "@shorpin/mocks/speed";

export const BACKEND_COOKIE = "shorpin-backend";

/** How slowly the mock answers this browser. See readMockSpeed. */
const MOCK_SPEED_COOKIE = "shorpin-mock-speed";

export type Backend = "mock" | "test";

interface SupabaseConfig {
  url: string;
  key: string;
}

function config(url: string | undefined, key: string | undefined): SupabaseConfig | undefined {
  return url && key ? { url, key } : undefined;
}

const defaultConfig = config(
  import.meta.env.VITE_SUPABASE_URL,
  import.meta.env.VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY,
);

const testConfig =
  import.meta.env.MODE === "preview"
    ? config(
        import.meta.env.VITE_TEST_SUPABASE_URL,
        import.meta.env.VITE_TEST_SUPABASE_PUBLISHABLE_DEFAULT_KEY,
      )
    : undefined;

/** True when this build can switch to the test project (preview builds only). */
export const canChooseBackend = testConfig !== undefined;

export function parseBackend(value: string | undefined): Backend {
  return canChooseBackend && value === "test" ? "test" : "mock";
}

function readCookie(cookieHeader: string | null, name: string) {
  return cookieHeader
    ?.split(/;\s*/)
    .find((cookie) => cookie.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

/**
 * The speed picked on the dev login page (login.dev.tsx), from a `Cookie`
 * header or `document.cookie`. Always the default in builds with no mock.
 */
export function readMockSpeed(cookieHeader: string | null): MockSpeed {
  return import.meta.env.MODE === "mock" || import.meta.env.MODE === "preview"
    ? parseMockSpeed(readCookie(cookieHeader, MOCK_SPEED_COOKIE))
    : DEFAULT_MOCK_SPEED;
}

/** A `document.cookie` value. Lasts for the browser session. */
export function serializeMockSpeedCookie(speed: MockSpeed) {
  return `${MOCK_SPEED_COOKIE}=${speed}; Path=/; SameSite=Lax`;
}

/**
 * What the banner says when the page's data isn't what it would be for real,
 * or null for no banner. Preview builds always say when the in-process mock
 * is answering rather than the test project. Local mock builds (`pnpm dev`,
 * the integration tests) only mention a slowed-down mock, so it isn't
 * mistaken for a real problem. Production and staging never show it.
 */
export function mocksBanner(cookieHeader: string | null): string | null {
  const speed = readMockSpeed(cookieHeader);
  const slow = speed === DEFAULT_MOCK_SPEED ? null : `${mockSpeeds[speed].label} backend`;
  if (import.meta.env.MODE !== "preview") return slow;
  if (parseBackend(readCookie(cookieHeader, BACKEND_COOKIE)) !== "mock") return null;
  return slow ? `Mocks enabled · ${slow}` : "Mocks enabled";
}

/** URL and publishable key for the backend a BACKEND_COOKIE value names. */
export function supabaseConfig(cookieValue: string | undefined): SupabaseConfig {
  const chosen = parseBackend(cookieValue) === "test" ? testConfig : defaultConfig;
  if (!chosen) {
    throw new Error(
      "Missing VITE_SUPABASE_URL or VITE_SUPABASE_PUBLISHABLE_DEFAULT_KEY environment variables",
    );
  }
  return chosen;
}

/** Cookie options for BACKEND_COOKIE. Readable from JS: realtime needs it. */
export const backendCookieOptions = {
  path: "/",
  sameSite: "lax",
  maxAge: 60 * 60 * 24 * 365,
} as const;
