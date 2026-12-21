// What preview mode takes from the shared mock backend and msw. Loaded
// through mocks.ts, which uses the bundle build:preview makes of this file,
// so a preview image needs only production dependencies.
export { http, passthrough } from "msw";
export { setupServer } from "msw/node";
export { waitlist } from "@shorpin/mocks/db";
export { handlers } from "@shorpin/mocks/handlers";
export { seed } from "@shorpin/mocks/seed";
export { collabLists, ownerLists, type SeedList } from "@shorpin/mocks/seed-data";
