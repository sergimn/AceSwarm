import { expect, test } from "vitest";
import { StartRace } from "../src/start-race.ts";

test("waits for the stream's own session, whether it opens or fails", async () => {
  const race = new StartRace("direct");
  expect(race.path).toBe("direct");
  await expect(race.next(Promise.resolve("session"))).resolves.toBe("own");
  const refused = Promise.reject(new Error("engine said no"));
  await expect(race.next(refused)).resolves.toBe("own");
});

test("stops waiting once a standby is hot, and a standby hot while nothing waits wakes nothing", async () => {
  const race = new StartRace("direct");
  race.standbyHot();
  const opening = Promise.withResolvers<string>();
  const next = race.next(opening.promise);
  race.standbyHot();
  await expect(next).resolves.toBe("standby");
  // The next wait goes on until the session opens.
  const again = race.next(opening.promise);
  opening.resolve("session");
  await expect(again).resolves.toBe("own");
});
