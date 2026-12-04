import { Registry } from "@prometheus-io/client";
import { createLogger } from "@aceswarm/shared/logger";
import { expect, test } from "vitest";
import type { AcestreamClient, EngineSession } from "../src/acestream.ts";
import type { NetgwClient } from "../src/clients.ts";
import { EnginePaths } from "../src/engine-paths.ts";
import type { EngineHandle, EngineManager } from "../src/engines.ts";
import { ControllerMetrics } from "../src/metrics.ts";
import { StandbyEngine } from "../src/standby-engine.ts";

const engine: EngineHandle = {
  containerId: "c2",
  name: "aceswarm-engine-s1-2",
  streamId: "s1",
  generation: 2,
  ip: "172.31.250.12",
  baseUrl: "http://172.31.250.12:6878",
  sharedPath: null,
};

const session: EngineSession = {
  playbackUrl: `${engine.baseUrl}/play`,
  statUrl: `${engine.baseUrl}/stat`,
  commandUrl: `${engine.baseUrl}/cmd`,
};

/** The stream's own engine, adopted as the standby on its path while the stream's session still opens there. */
function adoptedWhileOpening() {
  const opening = Promise.withResolvers<EngineSession>();
  const stopped: string[] = [];
  const netgw = { assign: () => Promise.resolve(), unassign: () => Promise.resolve() } as unknown as NetgwClient;
  const standby = StandbyEngine.adopted(
    "direct",
    engine,
    {
      streamId: "s1",
      engines: { remove: () => Promise.resolve() } as unknown as EngineManager,
      ace: {
        stopSession: (commandUrl: string) => {
          stopped.push(commandUrl);
          return Promise.resolve();
        },
      } as unknown as AcestreamClient,
      metrics: new ControllerMetrics(new Registry(), () => ({ streams: [], paths: [] })),
      logger: createLogger("test", "silent"),
      gateway: new EnginePaths(netgw),
      nextGeneration: () => 3,
      now: () => 1000,
    },
    opening.promise,
  );
  return { standby, opening, stopped };
}

test("a standby adopted while the stream's session opens takes that session rather than open another", async () => {
  const { standby, opening } = adoptedWhileOpening();
  const opens: string[] = [];
  const opened = standby.open((handle) => {
    opens.push(handle.name);
    return Promise.resolve(session);
  });
  opening.resolve(session);
  await opened;
  expect(standby.session).toBe(session);
  expect(opens).toEqual([]);
});

test("a standby adopted while the stream's session opens, and removed before it opened, stops that session once it opens", async () => {
  const { standby, opening, stopped } = adoptedWhileOpening();
  await standby.dispose("hot standby is off");
  expect(stopped).toEqual([]);
  opening.resolve(session);
  await new Promise((resolve) => setImmediate(resolve));
  expect(stopped).toEqual([session.commandUrl]);
});

test("a standby that went because the stream plays on its engine leaves its sessions to the engine", async () => {
  const { standby, opening, stopped } = adoptedWhileOpening();
  standby.session = session;
  standby.streamThere = true;
  await standby.dispose("the stream plays on its path now");
  opening.resolve({ ...session, commandUrl: `${engine.baseUrl}/cmd-opening` });
  await new Promise((resolve) => setImmediate(resolve));
  // A stop would end the stream's session of the same content on that engine too.
  expect(stopped).toEqual([]);
  expect(standby.session).toBeUndefined();
});

test("a standby being removed still owns its engine until the container is gone", async () => {
  const removal = Promise.withResolvers<undefined>();
  const removed: string[] = [];
  const engines = {
    remove: async (handle: Pick<EngineHandle, "containerId">, reason: string, why: string) => {
      await removal.promise;
      removed.push(`${handle.containerId} ${reason}: ${why}`);
    },
  } as unknown as EngineManager;
  const netgw = { assign: () => Promise.resolve(), unassign: () => Promise.resolve() } as unknown as NetgwClient;
  const standby = StandbyEngine.adopted("wg:a", engine, {
    streamId: "s1",
    engines,
    ace: { stopSession: () => Promise.resolve() } as unknown as AcestreamClient,
    metrics: new ControllerMetrics(new Registry(), () => ({ streams: [], paths: [] })),
    logger: createLogger("test", "silent"),
    gateway: new EnginePaths(netgw),
    nextGeneration: () => 3,
    now: () => 1000,
  });
  expect(standby.owns(engine)).toBe(true);

  const disposed = standby.dispose("hot standby is off");
  await new Promise((resolve) => setImmediate(resolve));
  // A start of the stream's own engine meanwhile must not remove the container a second time.
  expect(standby.owns(engine)).toBe(true);
  expect(standby.engine).toBeUndefined();

  removal.resolve(undefined);
  await disposed;
  // Its engine's run ends as a standby's, with what the standby went for.
  expect(removed).toEqual([`${engine.containerId} standby-removed: hot standby is off`]);
  expect(standby.owns(engine)).toBe(false);
});
