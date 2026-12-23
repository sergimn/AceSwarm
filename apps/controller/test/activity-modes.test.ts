import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "@aceswarm/shared/logger";
import { Registry } from "@prometheus-io/client";
import { expect, onTestFinished, test } from "vitest";
import { ActivityModes, HyperactiveNotAllowedError, type ModeSettings } from "../src/activity-modes.ts";
import { ModeMetrics } from "../src/mode-metrics.ts";
import { SettingsStore } from "../src/settings-store.ts";
import { Viewers } from "../src/viewers.ts";
import { MODE_SETTINGS } from "./fixtures.ts";

const MINUTE = 60_000;

async function setup(settings: Partial<ModeSettings> = {}, directory?: string) {
  const dataDir = directory ?? (await mkdtemp(join(tmpdir(), "aceswarm-modes-")));
  if (directory === undefined) {
    onTestFinished(async () => {
      await rm(dataDir, { recursive: true, force: true });
    });
  }
  /** `now` goes forward on both clocks; `jump` moves the wall clock alone, as setting the time does. */
  const clock = { now: 1_000_000, jump: 0 };
  const wall = () => clock.now + clock.jump;
  const store = new SettingsStore(dataDir);
  expect(await store.load()).toBeNull();
  const viewers = new Viewers({ pingMs: 60_000, now: wall });
  const registry = new Registry();
  const current: { modes?: ActivityModes } = {};
  /** The changes the orchestrator would hear of, as "from to". */
  const heard: string[] = [];
  const metrics = new ModeMetrics(registry, () => current.modes?.mode);
  const modes = new ActivityModes({
    store,
    viewers,
    settings: { ...MODE_SETTINGS, hyperactiveTimeoutMs: 10 * MINUTE, ...settings },
    metrics,
    logger: createLogger("test", "silent"),
    now: wall,
    monotonic: () => clock.now,
    changed: (from, to) => {
      heard.push(`${from} ${to}`);
    },
  });
  current.modes = modes;
  await modes.start();
  const changes = async () =>
    (await registry.metrics())
      .split("\n")
      .filter((line) => line.startsWith("aceswarm_mode_changes_total{") && !line.endsWith(" 0"));
  const gauge = async () => (await registry.metrics()).split("\n").filter((line) => line.startsWith("aceswarm_mode{"));
  return { modes, store, viewers, clock, dataDir, changes, gauge, heard };
}

test("starts in Normal, where only the streams someone watches run in full", async () => {
  const { modes, viewers, clock, gauge } = await setup();
  expect(modes.view()).toEqual({ mode: "normal", hyperactiveAllowed: true });
  expect(modes.runsInFull("s1")).toBe(false);
  viewers.report("aaaaaaaa", "s1", "Chrome");
  expect(modes.runsInFull("s1")).toBe(true);
  expect(modes.runsInFull("s2")).toBe(false);
  // It keeps running in full for a minute after its viewer left, then shares again.
  viewers.report("aaaaaaaa", null, "Chrome");
  clock.now += 59_000;
  expect(modes.runsInFull("s1")).toBe(true);
  clock.now += 1000;
  expect(modes.runsInFull("s1")).toBe(false);
  expect(await gauge()).toEqual([
    'aceswarm_mode{mode="hyperactive"} 0',
    'aceswarm_mode{mode="normal"} 1',
    'aceswarm_mode{mode="asleep"} 0',
  ]);
});

test("Hyperactive runs every stream in full, and goes back to Normal once not asked for again", async () => {
  const { modes, store, clock, changes, gauge } = await setup();
  await modes.request("hyperactive");
  expect(modes.mode).toBe("hyperactive");
  expect(modes.runsInFull("s1")).toBe(true);
  expect(store.stored().hyperactiveUntil).toBe(clock.now + 10 * MINUTE);
  expect(await gauge()).toContain('aceswarm_mode{mode="hyperactive"} 1');

  // Asked for again, it gets its whole time again.
  clock.now += 9 * MINUTE;
  await modes.check();
  expect(modes.mode).toBe("hyperactive");
  await modes.request("hyperactive");
  clock.now += 9 * MINUTE;
  await modes.check();
  expect(modes.mode).toBe("hyperactive");
  clock.now += MINUTE;
  await modes.check();
  expect(modes.mode).toBe("normal");
  expect(store.stored()).toMatchObject({ mode: "normal", hyperactiveUntil: null });
  expect(modes.runsInFull("s1")).toBe(false);
  expect((await changes()).toSorted((a, b) => a.localeCompare(b, "en"))).toEqual([
    'aceswarm_mode_changes_total{from="hyperactive",to="normal",reason="timeout"} 1',
    'aceswarm_mode_changes_total{from="normal",to="hyperactive",reason="asked"} 1',
  ]);
});

test("Normal can be asked for, and Hyperactive with a timeout of 0 never ends by itself", async () => {
  const { modes, store, clock, changes } = await setup({ hyperactiveTimeoutMs: 0 });
  await modes.request("hyperactive");
  expect(store.stored().hyperactiveUntil).toBeNull();
  clock.now += 1000 * MINUTE;
  await modes.check();
  expect(modes.mode).toBe("hyperactive");
  await modes.request("normal");
  expect(modes.mode).toBe("normal");
  expect(await changes()).toContain('aceswarm_mode_changes_total{from="hyperactive",to="normal",reason="asked"} 1');
});

test("Hyperactive is refused while the admin doesn't allow it", async () => {
  const { modes, store } = await setup({ hyperactiveAllowed: false });
  expect(modes.view()).toEqual({ mode: "normal", hyperactiveAllowed: false });
  await expect(modes.request("hyperactive")).rejects.toThrow(HyperactiveNotAllowedError);
  expect(() => {
    modes.checkAllowed("hyperactive");
  }).toThrow(HyperactiveNotAllowedError);
  modes.checkAllowed("normal");
  expect(store.stored().mode).toBe("normal");
});

test("a restart keeps Hyperactive with the time it had left, unless that ran out or the admin no longer allows it", async () => {
  const first = await setup();
  await first.modes.request("hyperactive");
  const until = first.clock.now + 10 * MINUTE;

  // Back before the time is up: it goes on until the same moment.
  const again = await setup({}, first.dataDir);
  again.clock.now = first.clock.now + 4 * MINUTE;
  await again.modes.start();
  expect(again.modes.mode).toBe("hyperactive");
  expect(again.store.stored().hyperactiveUntil).toBe(until);

  // Back after it: Normal.
  const late = await setup({}, first.dataDir);
  late.clock.now = until;
  await late.modes.start();
  expect(late.modes.mode).toBe("normal");
  expect(await late.changes()).toEqual([
    'aceswarm_mode_changes_total{from="hyperactive",to="normal",reason="timeout"} 1',
  ]);

  // Turned off by the admin meanwhile: Normal.
  await first.modes.request("hyperactive");
  const refused = await setup({ hyperactiveAllowed: false }, first.dataDir);
  expect(refused.modes.mode).toBe("normal");
  expect(await refused.changes()).toEqual([
    'aceswarm_mode_changes_total{from="hyperactive",to="normal",reason="not-allowed"} 1',
  ]);
});

test("a restart gives Hyperactive the configured time when it had none, and takes it away with a timeout of 0", async () => {
  const never = await setup({ hyperactiveTimeoutMs: 0 });
  await never.modes.request("hyperactive");
  expect(never.store.stored().hyperactiveUntil).toBeNull();

  const timed = await setup({ hyperactiveTimeoutMs: 5 * MINUTE }, never.dataDir);
  expect(timed.modes.mode).toBe("hyperactive");
  expect(timed.store.stored().hyperactiveUntil).toBe(timed.clock.now + 5 * MINUTE);

  const untimed = await setup({ hyperactiveTimeoutMs: 0 }, never.dataDir);
  expect(untimed.store.stored()).toMatchObject({ mode: "hyperactive", hyperactiveUntil: null });
});

test("Hyperactive asked for again while a check finds its time ran out stays on", async () => {
  const { modes, clock, changes } = await setup();
  await modes.request("hyperactive");
  clock.now += 10 * MINUTE;
  // The check every few seconds comes while the request still saves the new deadline.
  await Promise.all([modes.request("hyperactive"), modes.check()]);
  expect(modes.mode).toBe("hyperactive");
  expect(await changes()).toEqual(['aceswarm_mode_changes_total{from="normal",to="hyperactive",reason="asked"} 1']);

  // The other way round, the check ends it first, and the request turns it on again.
  clock.now += 10 * MINUTE;
  await Promise.all([modes.check(), modes.request("hyperactive")]);
  expect(modes.mode).toBe("hyperactive");
  expect(await changes()).toEqual([
    'aceswarm_mode_changes_total{from="hyperactive",to="normal",reason="timeout"} 1',
    'aceswarm_mode_changes_total{from="normal",to="hyperactive",reason="asked"} 2',
  ]);
});

test("a restart brings Hyperactive's end forward when HYPERACTIVE_TIMEOUT is shorter now", async () => {
  const first = await setup();
  await first.modes.request("hyperactive");
  expect(first.store.stored().hyperactiveUntil).toBe(first.clock.now + 10 * MINUTE);

  const shorter = await setup({ hyperactiveTimeoutMs: 2 * MINUTE }, first.dataDir);
  expect(shorter.modes.mode).toBe("hyperactive");
  expect(shorter.store.stored().hyperactiveUntil).toBe(shorter.clock.now + 2 * MINUTE);

  // A longer one doesn't lengthen the time it has left.
  const longer = await setup({ hyperactiveTimeoutMs: 30 * MINUTE }, first.dataDir);
  expect(longer.store.stored().hyperactiveUntil).toBe(shorter.clock.now + 2 * MINUTE);
});

test("Normal falls asleep once nobody watched any stream for NORMAL_TIMEOUT, and a player outside the page wakes it up", async () => {
  const { modes, viewers, clock, changes, gauge, heard } = await setup({ normalTimeoutMs: 20 * MINUTE });
  // Someone watches for a while: it stays awake, however long that is.
  viewers.report("aaaaaaaa", "s1", "Chrome");
  for (let minute = 0; minute < 30; minute += 1) {
    clock.now += MINUTE;
    viewers.report("aaaaaaaa", "s1", "Chrome");
    await modes.check();
  }
  expect(modes.mode).toBe("normal");
  // Its time counts from when they left.
  viewers.report("aaaaaaaa", null, "Chrome");
  clock.now += 20 * MINUTE - 1000;
  await modes.check();
  expect(modes.mode).toBe("normal");
  clock.now += 1000;
  await modes.check();
  expect(modes.mode).toBe("asleep");
  expect(modes.runsInFull("s1")).toBe(false);
  expect(heard).toEqual(["normal asleep"]);
  expect(await gauge()).toContain('aceswarm_mode{mode="asleep"} 1');

  // Asleep it stays, until a player outside the page asks for a stream.
  clock.now += 60 * MINUTE;
  await modes.check();
  expect(modes.mode).toBe("asleep");
  expect(await modes.wake("external-player")).toBe(true);
  expect(modes.mode).toBe("normal");
  expect(await modes.wake("external-player")).toBe(false);
  expect(heard).toEqual(["normal asleep", "asleep normal"]);
  // Awake, it gets its whole time again, though nobody watched since.
  clock.now += 20 * MINUTE - 1000;
  await modes.check();
  expect(modes.mode).toBe("normal");
  clock.now += 1000;
  await modes.check();
  expect(modes.mode).toBe("asleep");
  expect(await changes()).toEqual([
    'aceswarm_mode_changes_total{from="normal",to="asleep",reason="timeout"} 2',
    'aceswarm_mode_changes_total{from="asleep",to="normal",reason="external-player"} 1',
  ]);
});

test("asleep, asking for Normal or Hyperactive wakes it up, and it stays asleep across a restart", async () => {
  const first = await setup({ normalTimeoutMs: MINUTE });
  first.clock.now += MINUTE;
  await first.modes.check();
  expect(first.modes.mode).toBe("asleep");

  const again = await setup({ normalTimeoutMs: MINUTE }, first.dataDir);
  expect(again.modes.mode).toBe("asleep");
  await again.modes.request("normal");
  expect(again.modes.mode).toBe("normal");
  again.clock.now += MINUTE;
  await again.modes.check();
  await again.modes.request("hyperactive");
  expect(again.modes.mode).toBe("hyperactive");
  expect(await again.changes()).toEqual([
    'aceswarm_mode_changes_total{from="normal",to="asleep",reason="timeout"} 1',
    'aceswarm_mode_changes_total{from="asleep",to="normal",reason="asked"} 1',
    'aceswarm_mode_changes_total{from="asleep",to="hyperactive",reason="asked"} 1',
  ]);
});

test("Normal gets its whole time after Hyperactive ends, and never falls asleep with a NORMAL_TIMEOUT of 0", async () => {
  const timed = await setup({ normalTimeoutMs: 20 * MINUTE });
  await timed.modes.request("hyperactive");
  // Hyperactive never falls asleep, and nobody watched all along.
  timed.clock.now += 10 * MINUTE;
  await timed.modes.check();
  expect(timed.modes.mode).toBe("normal");
  timed.clock.now += 20 * MINUTE - 1000;
  await timed.modes.check();
  expect(timed.modes.mode).toBe("normal");
  timed.clock.now += 1000;
  await timed.modes.check();
  expect(timed.modes.mode).toBe("asleep");

  const never = await setup({ normalTimeoutMs: 0 });
  never.clock.now += 365 * 24 * 60 * MINUTE;
  await never.modes.check();
  expect(never.modes.mode).toBe("normal");
});

test("the wall clock jumping forward doesn't put it to sleep: Normal's time is only the time that went by", async () => {
  const { modes, viewers, clock } = await setup({ normalTimeoutMs: 20 * MINUTE });
  // As a Raspberry Pi with no battery for its clock does once it learns the time, after the
  // controller started.
  clock.now += MINUTE;
  clock.jump += 3 * 24 * 60 * MINUTE;
  await modes.check();
  expect(modes.mode).toBe("normal");
  clock.now += 19 * MINUTE - 1000;
  await modes.check();
  expect(modes.mode).toBe("normal");
  clock.now += 1000;
  await modes.check();
  expect(modes.mode).toBe("asleep");

  // Nor once someone watched: the time from when they left is taken in once.
  await modes.request("normal");
  viewers.report("aaaaaaaa", "s1", "Chrome");
  clock.now += 5 * MINUTE;
  await modes.check();
  viewers.report("aaaaaaaa", null, "Chrome");
  clock.now += 1000;
  await modes.check();
  clock.jump += 24 * 60 * MINUTE;
  clock.now += 1000;
  await modes.check();
  expect(modes.mode).toBe("normal");
  clock.now += 20 * MINUTE - 3000;
  await modes.check();
  expect(modes.mode).toBe("normal");
  clock.now += 2000;
  await modes.check();
  expect(modes.mode).toBe("asleep");
});

test("a viewer that goes quiet counts until its reports run out, and a player outside the page 30 s after it last asked", async () => {
  const { modes, viewers, clock } = await setup({ normalTimeoutMs: 20 * MINUTE });
  // A page's report counts for 2.5 times the 60 s between reports: a TV switched off says nothing.
  viewers.report("aaaaaaaa", "s1", "Chrome");
  clock.now += 150_000;
  await modes.check();
  clock.now += 1000;
  await modes.check();
  clock.now += 20 * MINUTE - 1000;
  await modes.check();
  expect(modes.mode).toBe("normal");
  clock.now += 1000;
  await modes.check();
  expect(modes.mode).toBe("asleep");

  // A player outside the page counts for 30 s after its last request.
  const player = () => {
    viewers.poll("s1", "192.0.2.7", "VLC/3.0.20");
  };
  expect(await modes.wake("external-player", player)).toBe(true);
  clock.now += 30_000;
  await modes.check();
  clock.now += 1000;
  await modes.check();
  clock.now += 20 * MINUTE - 1000;
  await modes.check();
  expect(modes.mode).toBe("normal");
  clock.now += 1000;
  await modes.check();
  expect(modes.mode).toBe("asleep");
});

test("a wake runs its first step only when it wakes AceSwarm up, before the change", async () => {
  const { modes, clock, heard } = await setup({ normalTimeoutMs: MINUTE });
  const steps: string[] = [];
  const step = () => {
    steps.push(`${modes.mode} ${String(heard.length)}`);
  };
  expect(await modes.wake("external-player", step)).toBe(false);
  clock.now += MINUTE;
  await modes.check();
  expect(await modes.wake("external-player", step)).toBe(true);
  expect(steps).toEqual(["asleep 1"]);
  expect(heard).toEqual(["normal asleep", "asleep normal"]);
});

test("a stack that was asleep wakes up when it starts with a NORMAL_TIMEOUT of 0", async () => {
  const first = await setup({ normalTimeoutMs: MINUTE });
  first.clock.now += MINUTE;
  await first.modes.check();
  expect(first.modes.mode).toBe("asleep");

  const again = await setup({ normalTimeoutMs: 0 }, first.dataDir);
  expect(again.modes.mode).toBe("normal");
  expect(again.heard).toEqual(["asleep normal"]);
  expect(await again.changes()).toEqual([
    'aceswarm_mode_changes_total{from="asleep",to="normal",reason="not-allowed"} 1',
  ]);
});
