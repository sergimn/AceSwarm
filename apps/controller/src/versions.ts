import type { ServiceVersion, VersionedService, VersionsView } from "@aceswarm/shared/api-types";
import { HttpError, requestJson } from "@aceswarm/shared/http";
import type { Logger } from "@aceswarm/shared/logger";
import type { BuildInfo } from "@aceswarm/shared/version";
import { Gauge, type Registry } from "@prometheus-io/client";
import type { DockerClient } from "./docker.ts";
import { ROLE_LABEL, STACK_LABEL } from "./engines.ts";

/** How often the controller asks the other parts for their version. */
export const VERSION_CHECK_MS = 60_000;
const REQUEST_TIMEOUT_MS = 3000;

export interface VersionCheckOptions {
  /** The controller's own version. */
  own: BuildInfo;
  /** The services to ask, at their API's base URL. */
  services: readonly { service: Exclude<VersionedService, "controller">; url: string }[];
  docker: Pick<DockerClient, "listContainers" | "inspectContainer">;
  stack: string;
  logger: Logger;
  /** Where to export the engines' versions (the other parts export their own). */
  registry?: Registry;
  /** Asks a service for its version (tests pass their own). */
  fetchVersion?: (url: string) => Promise<ServiceVersion>;
}

/**
 * Finds out which version every part of AceSwarm runs: the controller (and the page it serves),
 * the transcoder, the network gateway and each engine. The parts are only promised to work with
 * parts of the same version, so the page warns when they differ, and so does the log.
 */
export class VersionCheck {
  private readonly options: VersionCheckOptions;
  private readonly logger: Logger;
  private readonly fetchVersion: (url: string) => Promise<ServiceVersion>;
  /** Each service's last answer; a service that doesn't answer now keeps it (it may restart). */
  private readonly services = new Map<VersionedService, string>();
  /** The version of each running engine, by container id: an engine's image never changes. */
  private engines = new Map<string, string>();
  private lastReport = "";
  private timer: NodeJS.Timeout | undefined;

  constructor(options: VersionCheckOptions) {
    this.options = options;
    this.logger = options.logger.child({ component: "versions" });
    this.fetchVersion =
      options.fetchVersion ??
      ((url) => requestJson<ServiceVersion>(`${url}/version`, { timeoutMs: REQUEST_TIMEOUT_MS }));
    if (options.registry === undefined) {
      return;
    }
    const view = (): VersionsView => this.view();
    new Gauge({
      name: "aceswarm_engine_images",
      help:
        "Running engines by the AceSwarm version of their image (unknown: an image from before versions); " +
        "an engine keeps its image until it is replaced",
      labelNames: ["version"],
      registers: [options.registry],
      collect(this: Gauge<"version">) {
        this.reset();
        for (const { version, count } of view().engines) {
          this.set({ version }, count);
        }
      },
    });
  }

  start(intervalMs = VERSION_CHECK_MS): void {
    void this.check();
    this.timer = setInterval(() => {
      void this.check();
    }, intervalMs);
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Asks every part once. Never throws: a part that can't be asked keeps what it said last. */
  async check(): Promise<void> {
    await Promise.all(this.options.services.map(async ({ service, url }) => this.askService(service, url)));
    try {
      await this.findEngines();
    } catch (error) {
      this.logger.debug({ err: error }, "could not list the engines' versions");
    }
    this.report();
  }

  view(): VersionsView {
    const { own } = this.options;
    const counts = new Map<string, number>();
    for (const version of this.engines.values()) {
      counts.set(version, (counts.get(version) ?? 0) + 1);
    }
    return {
      version: own.version,
      commit: own.commit,
      services: [
        { service: "controller", version: own.version },
        ...this.options.services.map(({ service }) => ({ service, version: this.services.get(service) ?? null })),
      ],
      engines: [...counts]
        .map(([version, count]) => ({ version, count }))
        .toSorted((a, b) => a.version.localeCompare(b.version)),
    };
  }

  private async askService(service: VersionedService, url: string): Promise<void> {
    try {
      const answer = await this.fetchVersion(url);
      this.services.set(service, answer.version);
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) {
        // A service from before versions has no /version.
        this.services.set(service, "unknown");
        return;
      }
      this.logger.debug({ err: error, service }, "could not ask a service for its version");
    }
  }

  private async findEngines(): Promise<void> {
    const { docker, stack } = this.options;
    const containers = await docker.listContainers({ [STACK_LABEL]: stack, [ROLE_LABEL]: "engine" });
    const found = new Map<string, string>();
    for (const container of containers) {
      if (container.State !== "running") {
        continue;
      }
      const known = this.engines.get(container.Id);
      if (known !== undefined) {
        found.set(container.Id, known);
        continue;
      }
      const details = await docker.inspectContainer(container.Id);
      if (details !== undefined) {
        found.set(container.Id, envValue(details.Config.Env ?? [], "ACESWARM_VERSION") ?? "unknown");
      }
    }
    this.engines = found;
  }

  /** Logs when the parts that run another version than the controller change. */
  private report(): void {
    const view = this.view();
    const services = view.services
      .filter((entry) => entry.version !== null && entry.version !== view.version)
      .map((entry) => `${entry.service} ${entry.version ?? ""}`);
    const engines = view.engines
      .filter((entry) => entry.version !== view.version)
      .map((entry) => `${String(entry.count)} engines ${entry.version}`);
    const report = [...services, ...engines].join(", ");
    if (report === this.lastReport) {
      return;
    }
    this.lastReport = report;
    if (report === "") {
      this.logger.info({ version: view.version }, "every part of AceSwarm runs this version");
      return;
    }
    this.logger.warn(
      { version: view.version, others: report },
      "parts of AceSwarm run another version: only parts of the same version are known to work together",
    );
  }
}

function envValue(env: readonly string[], name: string): string | undefined {
  const entry = env.find((line) => line.startsWith(`${name}=`));
  const value = entry?.slice(name.length + 1).trim();
  return value === undefined || value === "" ? undefined : value;
}
