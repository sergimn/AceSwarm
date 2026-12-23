import { randomUUID } from "node:crypto";
import type { PathView } from "@aceswarm/shared/api-types";
import type { Logger } from "@aceswarm/shared/logger";
import { EngineError, type AcestreamClient, type AskedBy, type LookedUp } from "./acestream.ts";
import { lookupFails } from "./path-start-health.ts";
import type { SharedEngines } from "./shared-engines.ts";
import {
  defaultStreamName,
  type FoundStream,
  type PendingStream,
  type StreamConfig,
  type StreamStore,
} from "./stream-store.ts";
import { nameFromTitle } from "./stream-title.ts";
import { isTransportFile } from "./transport-file.ts";

/** How many streams are looked up at once: a long list doesn't ask an engine for everything together. */
export const LOOKUPS_AT_ONCE = 8;
/**
 * How long an engine gets to answer. One that reaches Acestream's lookup answers within a second,
 * says after 2 to 3 seconds that it knows no such content ID, and after 15 that it knows no such
 * infohash. Where the lookup is blocked it can take 45 seconds to give up: another path is better.
 */
const ANSWER_TIMEOUT_MS = 20_000;
/** The wait after a lookup that failed on every path; it doubles each time, up to the longest one. */
export const FIRST_RETRY_MS = 30_000;
export const LONGEST_RETRY_MS = 10 * 60_000;
/** How long a stream that turned out to be in the list already stays there to say so. */
export const DUPLICATE_SHOWN_MS = 30_000;

const LOOKING_UP = "looking up its infohash";

/** What the API says of a stream that waits for its infohash. */
export interface LookupView {
  failed: boolean;
  /** When it started to be so. */
  since: number;
  message: string;
}

export interface InfohashLookupDeps {
  store: Pick<StreamStore, "listAll" | "settle" | "remove">;
  /** The engines to ask: each path's shared engine, which is started for it where there is none. */
  shared: Pick<SharedEngines, "acquire" | "releaseStandby" | "view">;
  ace: Pick<AcestreamClient, "lookUp">;
  /** The paths an engine may use now, those that are up; none while no engine should run. */
  paths: () => PathView[];
  favouritePath: () => string | null;
  /** A stream has its infohash now, and so another ID than `pendingId` when it was given a content ID. */
  settled: (stream: StreamConfig, pendingId: string) => void;
  logger: Logger;
  now?: () => number;
}

interface Lookup extends LookupView {
  running: boolean;
  /** When it is looked up next; a duplicate leaves the list then. */
  at: number;
  waitMs: number;
  /** When it was looked up last; 0 when it never was, or someone asked for it. */
  lastAt: number;
  /** The paths it was last looked up on that have been up ever since: any other is worth a try at once. */
  tried: Set<string>;
  /** What an engine found, once it turned out that another stream has that infohash. */
  duplicate: FoundStream | undefined;
}

type Answer = { found: FoundStream } | { refused: boolean };

/**
 * Finds the infohash of the streams in the list that were added by a content ID, or by a value that
 * doesn't say whether it is one (both kinds are 40 hexadecimal characters). AceSwarm knows a stream
 * by its infohash only, so nothing else runs for such a stream until it has one (see
 * `PendingStream`).
 *
 * An engine that never had the content gives it (`get_media_files`) once it reached Acestream's
 * lookup, and with it the broadcast's title and its transport file. Each stream is looked up on one
 * path after the other until an engine finds it, by the path's shared engine; while a path has none,
 * one is started, which goes again like every shared engine nobody uses. A value that may be of
 * either kind is asked for as both at once: only the right one is found. When no path finds it, it is
 * looked up again after a wait that doubles each time, or as soon as there is a path it was not
 * looked up on (a new one, one that came back, or all of them once AceSwarm wakes up).
 *
 * Two streams with one infohash are the same: the one that turns out to be in the list already says
 * so for `DUPLICATE_SHOWN_MS`, and then leaves it.
 */
export class InfohashLookup {
  private readonly deps: InfohashLookupDeps;
  private readonly now: () => number;
  private readonly logger: Logger;
  /** The lookup of each pending stream, by its ID. */
  private readonly lookups = new Map<string, Lookup>();
  private readonly running = new Set<Promise<void>>();

  constructor(deps: InfohashLookupDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.logger = deps.logger.child({ component: "infohash-lookup" });
  }

  /**
   * Called whenever a stream was added, the paths were read or AceSwarm woke up: starts the lookups
   * that are due. Resolves at once; `idle` waits for them.
   */
  tick(): void {
    const pending = this.deps.store.listAll().filter((stream) => stream.infohash === null);
    const ids = new Set(pending.map((stream) => stream.id));
    for (const id of this.lookups.keys()) {
      if (!ids.has(id)) {
        this.lookups.delete(id);
      }
    }
    const paths = new Set(this.deps.paths().map((path) => path.id));
    for (const lookup of this.lookups.values()) {
      lookup.tried = lookup.tried.intersection(paths);
    }
    if (paths.size === 0) {
      return;
    }
    // The one looked up longest ago first, so that a long list of streams nobody can find, which are
    // all due again when a path comes back, doesn't keep the others from their turn.
    const inTurn = pending.toSorted((a, b) => this.of(a.id).lastAt - this.of(b.id).lastAt);
    for (const stream of inTurn) {
      const lookup = this.of(stream.id);
      const known = lookup.duplicate !== undefined;
      // A duplicate asks no engine, so it leaves the list on time whatever the others do.
      if (!known && this.running.size >= LOOKUPS_AT_ONCE) {
        continue;
      }
      const newPath = !known && !paths.isSubsetOf(lookup.tried);
      if (!lookup.running && (lookup.at <= this.now() || newPath)) {
        this.start(stream, lookup);
      }
    }
  }

  /** Looks the stream up now, instead of once its wait is over. */
  retry(id: string): void {
    const lookup = this.of(id);
    if (lookup.duplicate !== undefined) {
      return;
    }

    lookup.at = 0;
    lookup.lastAt = 0;
    lookup.waitMs = FIRST_RETRY_MS;
    this.say(lookup, false, LOOKING_UP);
    this.tick();
  }

  view(id: string): LookupView {
    const { failed, since, message } = this.of(id);
    const waits = !failed && this.deps.paths().length === 0;
    return { failed, since, message: waits ? "waiting for a network path to look up its infohash" : message };
  }

  /** Resolves once no lookup is in progress. */
  async idle(): Promise<void> {
    while (this.running.size > 0) {
      await Promise.all(this.running);
    }
  }

  private of(id: string): Lookup {
    const known = this.lookups.get(id);
    if (known !== undefined) {
      return known;
    }
    const lookup = {
      running: false,
      at: 0,
      waitMs: FIRST_RETRY_MS,
      lastAt: 0,
      tried: new Set<string>(),
      failed: false,
      since: this.now(),
      message: LOOKING_UP,
      duplicate: undefined,
    };
    this.lookups.set(id, lookup);
    return lookup;
  }

  private start(stream: PendingStream, lookup: Lookup): void {
    lookup.running = true;
    lookup.lastAt = this.now();
    const run = this.run(stream, lookup)
      .catch((error: unknown) => {
        this.logger.warn({ err: error, stream: stream.id }, "could not save what the lookup of a stream found");
        this.fail(lookup, "its infohash could not be saved; trying again");
      })
      .finally(() => {
        lookup.running = false;
        this.running.delete(run);
        // The next ones of a long list, which waited for this one.
        this.tick();
      });
    this.running.add(run);
  }

  private async run(stream: PendingStream, lookup: Lookup): Promise<void> {
    const shown = lookup.duplicate;
    const order = this.inOrder();
    lookup.tried = new Set(order);
    const answer = shown === undefined ? await this.lookUp(stream, order) : { found: shown };
    if (!("found" in answer)) {
      this.fail(
        lookup,
        answer.refused
          ? "Acestream finds no broadcast with this ID; trying again"
          : "the lookup of its infohash does not answer; trying again",
      );
      return;
    }
    const outcome = await this.deps.store.settle(stream.id, answer.found);
    if (outcome === undefined) {
      // It was removed meanwhile.
      return;
    }
    if ("stream" in outcome) {
      this.logger.info({ stream: outcome.stream.id, addedAs: stream.id }, "found the infohash of a stream");
      this.deps.settled(outcome.stream, stream.id);
      return;
    }
    const other = outcome.duplicateOf;
    if (shown !== undefined) {
      this.logger.info({ stream: other.id, addedAs: stream.id }, "removed a stream that was in the list already");
      await this.deps.store.remove(stream.id);
      return;
    }
    const name = other.name ?? defaultStreamName(other.id);
    this.say(lookup, true, `already in the list as "${name}"; this one goes in a moment`);
    lookup.duplicate = answer.found;
    lookup.at = this.now() + DUPLICATE_SHOWN_MS;
  }

  private fail(lookup: Lookup, message: string): void {
    this.say(lookup, true, message);
    lookup.at = this.now() + lookup.waitMs;
    lookup.waitMs = Math.min(lookup.waitMs * 2, LONGEST_RETRY_MS);
  }

  private say(lookup: Lookup, failed: boolean, message: string): void {
    if (lookup.message !== message) {
      lookup.since = this.now();
    }
    lookup.failed = failed;
    lookup.message = message;
  }

  /** Asks on one path after the other. `refused` when every path's engine said that it found nothing. */
  private async lookUp(stream: PendingStream, paths: readonly string[]): Promise<Answer> {
    let refused = true;
    for (const path of paths) {
      // The path may have gone meanwhile, or AceSwarm fallen asleep.
      if (this.deps.paths().every(({ id }) => id !== path)) {
        refused = false;
        continue;
      }
      try {
        return { found: await this.askOn(path, stream) };
      } catch (error) {
        const errors: unknown[] = error instanceof AggregateError ? error.errors : [error];
        const said = errors.every((each) => each instanceof EngineError);
        refused &&= said;
        this.logger.info(
          { err: errors[0], stream: stream.id, path },
          said ? "the engine finds no broadcast with the stream's ID" : "could not look up the stream's infohash",
        );
      }
    }
    return { refused };
  }

  /**
   * The paths, best first: those whose engines reach the lookup, as far as is known, and of these
   * the ones that have an engine already, then the favourite one, then the healthiest.
   */
  private inOrder(): string[] {
    const running = new Set(this.deps.shared.view().map(({ path }) => path));
    const favourite = this.deps.favouritePath();
    const rank = (path: PathView): number =>
      (lookupFails(path.startHealth) ? 0 : 8) +
      (path.startHealth === "suspect" ? 0 : 4) +
      (running.has(path.id) ? 2 : 0) +
      (path.id === favourite ? 1 : 0);
    return this.deps
      .paths()
      .toSorted((a, b) => rank(b) - rank(a) || b.score - a.score)
      .map(({ id }) => id);
  }

  private async askOn(path: string, stream: PendingStream): Promise<FoundStream> {
    // Not a stream's ID: the engine would take the lookup for a session of that stream.
    const user = `lookup-${randomUUID()}`;
    const engine = await this.deps.shared.acquire(path, user, "standby");
    let found = false;
    try {
      const ask = async (by: AskedBy): Promise<LookedUp> =>
        this.deps.ace.lookUp(engine.baseUrl, by, stream.given, ANSWER_TIMEOUT_MS);
      const { infohash, title, transportFile } = await Promise.any([ask("content_id"), ask("infohash")]);
      found = true;
      return {
        infohash,
        title: nameFromTitle(title),
        transportFile:
          transportFile !== null && isTransportFile(transportFile)
            ? { data: transportFile, keptAt: new Date(this.now()).toISOString() }
            : null,
      };
    } finally {
      // An engine that finds nothing isn't kept for it: streams nobody can find would keep it for good.
      await this.deps.shared.releaseStandby(engine, user, found);
    }
  }
}
