import type { ContainerRuntime, EnginesNetworkView } from "@aceswarm/shared/api-types";
import type { Logger } from "@aceswarm/shared/logger";
import { Gauge, type Registry } from "@prometheus-io/client";

/** How often the Docker API is asked again while it doesn't answer, as while the socket proxy starts. */
export const RUNTIME_RETRY_MS = 10_000;
/**
 * After this many failed asks in a row (the first, then one every 10 s for a minute), the log says
 * the setting is not checked yet.
 */
export const RUNTIME_FAILURES_TO_WARN = 7;
/** How often a wrong setting is logged again: it stays wrong until the stack restarts with another. */
export const PROBLEM_LOG_MS = 600_000;

/**
 * Whether ACESWARM_ENGINES_INTERNAL says the engines network is internal, read the way Docker
 * Compose reads it for the network's `internal:` in compose.yaml.
 */
export function parseInternal(value: string): boolean {
  return ["true", "y", "yes", "on"].includes(value.trim().toLowerCase());
}

const RESTART = "and restart the stack: docker compose down, then docker compose up -d.";

/**
 * What is wrong with an engines network that is (or isn't) internal on this runtime, and how to
 * fix it; null when it suits the runtime. Engines send all their traffic to the network gateway,
 * which forwards only what comes from a known engine's address. Docker drops traffic that leaves
 * an internal network's subnet, so it never gets there. Podman's netavark masquerades traffic on a
 * network that isn't internal once the host's bridge netfilter is on, so it comes from the
 * network's own address instead, and the gateway drops it; a host without it plays.
 */
export function enginesNetworkProblem(runtime: ContainerRuntime, internal: boolean): string | null {
  if (runtime === "podman" && !internal) {
    return (
      "Ace Swarm runs on Podman, but its engines network is not internal. Podman can then hide which " +
      "engine sent each packet, and where it does, the network gateway drops the engines' traffic and " +
      `streams don't start. Set ACESWARM_ENGINES_INTERNAL=true in .env ${RESTART}`
    );
  }
  if (runtime === "docker" && internal) {
    return (
      "Ace Swarm runs on Docker, but its engines network is internal. Docker then drops the engines' " +
      "traffic to the internet, so streams don't start. Set ACESWARM_ENGINES_INTERNAL=false in .env " +
      `(or remove the line) ${RESTART}`
    );
  }
  return null;
}

export interface EnginesNetworkCheckDeps {
  /** Which runtime the Docker API is (`DockerClient.runtime`); undefined when it names neither. */
  runtime: () => Promise<ContainerRuntime | undefined>;
  /**
   * The setting: the engines network is internal (ACESWARM_ENGINES_INTERNAL). Undefined when
   * compose.yaml doesn't pass it, as an older one doesn't: the check doesn't run then.
   */
  internal: boolean | undefined;
  logger: Logger;
  /** Registers the `aceswarm_engines_network_setting_wrong` gauge; no metric without it. */
  registry?: Registry;
  retryMs?: number;
  logEveryMs?: number;
}

/**
 * Checks once that the engines network suits the container runtime, asking the Docker API until
 * it answers. A wrong setting goes to the log as an error (and again every `logEveryMs`), to the
 * UI through `view`, and to the metrics. Nothing else changes: streams start as before.
 */
export class EnginesNetworkCheck {
  private readonly deps: EnginesNetworkCheckDeps;
  private runtime: ContainerRuntime | null = null;
  private problem: string | null = null;
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  constructor(deps: EnginesNetworkCheckDeps) {
    this.deps = deps;
    if (deps.registry !== undefined) {
      const gauge = new Gauge<"runtime" | "internal">({
        name: "aceswarm_engines_network_setting_wrong",
        help:
          "1 when ACESWARM_ENGINES_INTERNAL doesn't suit the container runtime (true on Docker, false on " +
          "Podman), which keeps streams from starting (on Podman, where it masquerades engine traffic); 0 " +
          "when it suits. None until the Docker API said which runtime it is, nor when it is neither Docker's nor " +
          "Podman's, or compose.yaml doesn't pass the controller the setting: then it isn't checked",
        labelNames: ["runtime", "internal"],
        registers: [deps.registry],
        collect: () => {
          gauge.reset();
          if (this.runtime !== null && deps.internal !== undefined) {
            gauge.set({ runtime: this.runtime, internal: String(deps.internal) }, this.problem === null ? 0 : 1);
          }
        },
      });
    }
  }

  start(): void {
    if (this.deps.internal === undefined) {
      this.deps.logger.info(
        "compose.yaml doesn't pass the controller ACESWARM_ENGINES_INTERNAL (an older compose.yaml): it is not checked",
      );
      return;
    }
    void this.ask(this.deps.internal);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  view(): EnginesNetworkView {
    return { runtime: this.runtime, internal: this.deps.internal ?? null, problem: this.problem };
  }

  private async ask(internal: boolean): Promise<void> {
    const { logger } = this.deps;
    let runtime: ContainerRuntime | undefined;
    try {
      runtime = await this.deps.runtime();
    } catch (error) {
      if (this.stopped) {
        return;
      }
      this.failures += 1;
      if (this.failures === RUNTIME_FAILURES_TO_WARN) {
        logger.warn(
          { err: error },
          "the Docker API has not said which runtime it is for a minute: ACESWARM_ENGINES_INTERNAL is not checked until it does",
        );
      } else {
        logger.debug({ err: error }, "could not ask the Docker API which runtime it is; asking again");
      }
      this.timer = setTimeout(() => void this.ask(internal), this.deps.retryMs ?? RUNTIME_RETRY_MS);
      return;
    }
    if (this.stopped) {
      return;
    }
    if (runtime === undefined) {
      logger.warn(
        { enginesNetworkInternal: internal },
        "the Docker API is neither Docker's nor Podman's, as far as its version says: ACESWARM_ENGINES_INTERNAL is not checked",
      );
      return;
    }
    this.runtime = runtime;
    this.problem = enginesNetworkProblem(runtime, internal);
    if (this.problem === null) {
      logger.info({ runtime, enginesNetworkInternal: internal }, "the engines network suits the container runtime");
      return;
    }
    this.logProblem(internal);
  }

  private logProblem(internal: boolean): void {
    if (this.stopped || this.problem === null) {
      return;
    }
    this.deps.logger.error({ runtime: this.runtime, enginesNetworkInternal: internal }, this.problem);
    this.timer = setTimeout(() => {
      this.logProblem(internal);
    }, this.deps.logEveryMs ?? PROBLEM_LOG_MS);
  }
}
