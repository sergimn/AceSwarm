import type { PathStatus, PathStrategyName, StartHealthState } from "@aceswarm/shared/api-types";
import type { Logger } from "@aceswarm/shared/logger";
import type { Health } from "./health.ts";
import { initialPath, pathScore, rememberHealth, switchTarget, type PathMemory } from "./path-selector.ts";
import { lookupFails } from "./path-start-health.ts";

export interface StreamPathsDeps {
  /** Latest network path status from the gateway (empty when it is unreachable). */
  paths: () => PathStatus[];
  /** Whether the network policy lets engines use a path (the direct path is off with WireGuard only). */
  pathAllowed?: ((path: string) => boolean) | undefined;
  /** Number of running streams per path. */
  pathLoad: () => ReadonlyMap<string, number>;
  /** The favourite path from the settings, or null for none. */
  favouritePath?: (() => string | null) | undefined;
  /** Whether sessions start on a path (see `PathStartHealth`); `ok` for every path without it. */
  startHealth?: ((path: string) => StartHealthState) | undefined;
  /** Whether the canary checks a path that does not start streams (see `PathCanary.canCheck`). */
  canaryChecks?: ((path: string) => boolean) | undefined;
  /** The stream's next session can open from its kept transport file (see `StreamRecord.opensFromFile`). */
  opensFromFile?: (() => boolean) | undefined;
  strategy: PathStrategyName;
  logger: Logger;
}

/**
 * The network paths one stream may use and its choice among them: the gateway's paths minus the
 * ones the network policy turns off, scored with the stream's own history on each of them.
 *
 * A path that is up but can't start streams (`failing`: engines there could not load the content
 * of streams that load on another path) is left out of every choice that needs a new session
 * there (see `avoided`): a start, a path switch, a standby and the favourite path. A stream that
 * plays there plays on. So is a path that starts only streams with a kept transport file
 * (`known-only`), for a stream without one. A stream whose next session can open from its kept file
 * needs no lookup there (it opens from the file first on such a path), and uses both like any other
 * path.
 */
export class StreamPaths {
  private readonly deps: StreamPathsDeps;
  private readonly memory: PathMemory = new Map();

  constructor(deps: StreamPathsDeps) {
    this.deps = deps;
  }

  /** True once the gateway's paths are known. */
  get known(): boolean {
    return this.deps.paths().length > 0;
  }

  allowed(path: string): boolean {
    return this.deps.pathAllowed?.(path) ?? true;
  }

  /** The gateway's paths that the policy lets the stream use. */
  usable(): PathStatus[] {
    return this.deps.paths().filter((path) => this.allowed(path.id));
  }

  /** Whether sessions start on the path (see `PathStartHealth`). */
  startHealth(path: string): StartHealthState {
    return this.deps.startHealth?.(path) ?? "ok";
  }

  /** The path can't start the stream: a new session of it there can't load its content. */
  failing(path: string | null): boolean {
    return path !== null && lookupFails(this.startHealth(path)) && this.deps.opensFromFile?.() !== true;
  }

  /**
   * The path can't start streams, and no new session goes there: another path the stream may use
   * is up and can, and the canary checks this one again, as no stream would try it. Without a
   * canary check (it is off, or no stream plays on another path to check with) the path is chosen
   * like any other, so that a stream's own try there finds when it works again.
   */
  avoided(path: string | null): boolean {
    return (
      path !== null &&
      this.failing(path) &&
      this.deps.canaryChecks?.(path) === true &&
      this.usable().some((other) => other.up && other.id !== path && !this.failing(other.id))
    );
  }

  /** The paths the stream may use for a new session; one of them is up whenever one it may use is. */
  private startable(): PathStatus[] {
    return this.usable().filter((path) => !this.avoided(path.id));
  }

  /** The gateway's paths are known, but none that the stream may use is up. */
  noneUsable(): boolean {
    return this.known && this.usable().every((path) => !path.up);
  }

  /** Why the stream waits when `noneUsable()`. */
  waitingMessage(): string {
    const wireguardOnly = this.deps.paths().some((path) => !this.allowed(path.id));
    return wireguardOnly
      ? "WireGuard only is on and no WireGuard path is up; waiting for one"
      : "no network path is up; waiting for one";
  }

  /** Records one health observation of the stream on its current path. */
  remember(path: string, healthy: boolean): void {
    rememberHealth(this.memory, path, healthy);
  }

  /**
   * Records the stream's health on its path, when it says something about the path: not while it
   * starts, not while its broadcast sends nothing new (that is the same on every path), and not
   * while its engine serves the broadcast too far behind (that is where the session started).
   */
  rememberHealth(path: string | null, health: Health): void {
    const starts = health.state === "starting" || health.state === "buffering";
    const says = !starts && health.state !== "stale-source" && health.lagging !== true;
    if (path !== null && says) {
      this.remember(path, health.healthy);
    }
  }

  /** The gateway has the path (a WireGuard path goes once its profile is removed). */
  exists(path: string): boolean {
    return this.deps.paths().some((candidate) => candidate.id === path);
  }

  /**
   * The favourite path, while the stream may move to it: the gateway has it, the policy allows it,
   * it is up, and it is not `avoided`. Undefined otherwise, and with no favourite.
   */
  favourite(): string | undefined {
    const favourite = this.deps.favouritePath?.() ?? null;
    return this.startable().find((path) => path.up && path.id === favourite)?.id;
  }

  /**
   * The paths a stream on `current` keeps standbys on: the other ones it may use that are up and
   * not `avoided`, best first (the gateway's probes and the stream's own history on each, as
   * for a path switch). The favourite path comes before the others, whatever its score: the stream
   * is to move there.
   */
  standbyCandidates(current: string | null): string[] {
    const favourite = this.favourite();
    return this.usable()
      .filter((path) => path.up && path.id !== current && !this.avoided(path.id))
      .map((path) => ({ id: path.id, score: path.id === favourite ? Infinity : pathScore(path, this.memory) }))
      .toSorted((a, b) => b.score - a.score)
      .map(({ id }) => id);
  }

  /** The path is down, or gone (its WireGuard profile was removed). */
  isDown(path: string | null): boolean {
    return path !== null && this.known && this.deps.paths().find((candidate) => candidate.id === path)?.up !== true;
  }

  /** Another path the stream may use is up, and not `avoided`. */
  hasAlternative(current: string | null): boolean {
    return this.startable().some((path) => path.up && path.id !== current);
  }

  /**
   * The stream may leave `current`: another path is up, and it stayed long enough, or `current` is
   * down, or `avoided`: a stream that stalls there may need a new session, which can't open there.
   */
  canSwitch(current: string | null, sinceSwitchMs: number, minDwellMs: number): boolean {
    return (
      this.hasAlternative(current) && (sinceSwitchMs >= minDwellMs || this.isDown(current) || this.avoided(current))
    );
  }

  /**
   * Path for a start attempt. A stream that cannot even start on its path (for example because
   * the direct connection blocks it) tries the next best path every second failed attempt, like
   * the recovery ladder does for a stream that was playing.
   */
  forStart(remembered: string | null, failures: number): string | undefined {
    const preferred = initialPath({
      strategy: this.deps.strategy,
      paths: this.startable(),
      memory: this.memory,
      load: this.deps.pathLoad(),
      remembered,
      favourite: this.favourite(),
    });
    if (preferred === undefined || failures < 2 || failures % 2 !== 0) {
      return preferred;
    }
    const alternative = this.switchTarget(preferred);
    if (alternative !== undefined) {
      this.deps.logger.info(
        { from: preferred, to: alternative, failures },
        "stream does not start; trying another path",
      );
    }
    return alternative ?? preferred;
  }

  /** Where a failing stream should move (see `switchTarget`); undefined when no other path is up. */
  switchTarget(current: string): string | undefined {
    return switchTarget({ strategy: this.deps.strategy, paths: this.startable(), memory: this.memory, current });
  }
}

/** A fixed number of slots, taken without waiting: limits how many streams move at once. */
export class MoveSlots {
  private free: number;

  constructor(size: number) {
    this.free = size;
  }

  tryTake(): boolean {
    if (this.free === 0) {
      return false;
    }
    this.free -= 1;
    return true;
  }

  release(): void {
    this.free += 1;
  }
}
