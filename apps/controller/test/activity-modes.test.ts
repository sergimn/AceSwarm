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

const MINUTE = 60_000;

async function setup(settings: Partial<ModeSettings> = {}, directory?: string) {
  const dataDir = directory ?? (await mkdtemp(join(tmpdir(), "aceswarm-modes-")));
  if (directory === undefined) {
    onTestFinished(async () => {
      await rm(dataDir, { recursive: true, force: true });
    });
  }
  const clock = { now: 1_000_000 };
  const store = new SettingsStore(dataDir);
  expect(await store.load()).toBeNull();
  const viewers = new Viewers({ pingMs: 60_000, now: () => clock.now });
  const registry = new Registry();
  const current: { modes?: ActivityModes } = {};
  const metrics = new ModeMetrics(registry, () => current.modes?.mode);
  const modes = new ActivityModes({
    store,
    viewers,
    settings: { hyperactiveAllowed: true, hyperactiveTimeoutMs: 10 * MINUTE, ...settings },
    metrics,
    logger: createLogger("test", "silent"),
    now: () => clock.now,
  });
  current.modes = modes;
  await modes.start();
  const changes = async () =>
    (await registry.metrics())
      .split("\n")
      .filter((line) => line.startsWith("aceswarm_mode_changes_total{") && !line.endsWith(" 0"));
  const gauge = async () => (await registry.metrics()).split("\n").filter((line) => line.startsWith("aceswarm_mode{"));
  return { modes, store, viewers, clock, dataDir, changes, gauge };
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
  expect(await gauge()).toEqual(['aceswarm_mode{mode="hyperactive"} 0', 'aceswarm_mode{mode="normal"} 1']);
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

test("a restart brings Hyperactive's end forward when HIPERACTIVE_TIMEOUT is shorter now", async () => {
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
