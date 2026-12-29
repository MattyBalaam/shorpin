import { delay } from "msw/utils/delay";
import { MOCK_SPEED_HEADER, mockSpeeds, parseMockSpeed } from "./speed.ts";

/**
 * Waits as long as the request's speed header asks (msw's own short default
 * without one). Every handler awaits this first. It isn't a single
 * fall-through handler listed before the others because msw counts that as a
 * match, so a request nothing mocks would be let through instead of rejected,
 * and server.ts would end up fetching itself.
 */
export function mockDelay(request: Request) {
  return delay(mockSpeeds[parseMockSpeed(request.headers.get(MOCK_SPEED_HEADER))].delay);
}
