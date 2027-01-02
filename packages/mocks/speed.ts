// How slowly the mock answers, to see the app on a slow backend. The app
// names a speed in this header on its Supabase requests, so one user can slow
// their own requests without affecting anyone else's. Kept free of msw
// imports: the app's client bundle uses it too.
export const MOCK_SPEED_HEADER = "x-mock-speed";

/**
 * `delay` is per request, in ms: a page that makes several in turn adds them
 * up. Three in a row is common, so "very slow" stays under the 5s after which
 * React Router gives up on streamed data (`streamTimeout` in entry.server.tsx).
 */
export const mockSpeeds = {
  normal: { label: "Normal", delay: undefined },
  slow: { label: "Slow", delay: 500 },
  "very-slow": { label: "Very slow", delay: 1_500 },
} as const;

export type MockSpeed = keyof typeof mockSpeeds;

export const DEFAULT_MOCK_SPEED: MockSpeed = "normal";

export function parseMockSpeed(value: string | null | undefined): MockSpeed {
  return value && Object.hasOwn(mockSpeeds, value) ? (value as MockSpeed) : DEFAULT_MOCK_SPEED;
}
