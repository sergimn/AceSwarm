import type { ServiceVersion, VersionedService, VersionsView } from "@aceswarm/shared/api-types";
import { HttpError, requestJson } from "@aceswarm/shared/http";
import type { Logger } from "@aceswarm/shared/logger";
import { buildLabel, sameBuild, type BuildInfo } from "@aceswarm/shared/version";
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
  /** The image the controller starts engines from (ENGINE_IMAGE). */
  engineImage: string;
  docker: Pick<DockerClient, "listContainers" | "inspectContainer" | "inspectImage">;
  stack: string;
  logger: Logger;
  /** Where to export the engines' versions (the other parts export their own). */
  registry?: Registry;
  /** Asks a service for its version (tests pass their own). */
  fetchVersion?: (url: string) => Promise<ServiceVersion>;
}

interface Engine {
  build: BuildInfo;
  /** The id of its image; empty when the runtime didn't say. */
  imageId: string;
}

/** An image id without its `sha256:` prefix, which runtimes write in some places and not others. */
function imageId(id = ""): string {
  return id.replace(/^sha256:/, "");
}

/** An image's build, from its environment: `unknown` when it doesn't say. */
function buildOf(env: readonly string[]): BuildInfo {
  return { version: envValue(env, "ACESWARM_VERSION") ?? "unknown", commit: envValue(env, "ACESWARM_COMMIT") ?? "" };
}

/**
 * Finds out which version every part of AceSwarm runs: the controller (and the page it serves),
 * the transcoder, the network gateway, the engine image and each engine. The parts are only
 * promised to work with parts of the same version, so the page warns when they differ, and so does
 * the log.
 */
export class VersionCheck {
  private readonly options: VersionCheckOptions;
  private readonly logger: Logger;
  private readonly fetchVersion: (url: string) => Promise<ServiceVersion>;
  /** Each service's last answer; a service that doesn't answer now keeps it (it may restart). */
  private readonly services = new Map<VersionedService, BuildInfo>();
  /** The engine image's id and build; undefined while there is no image of that name. */
  private image: { id: string; build: BuildInfo } | undefined;
  /** Each running engine, by container id: an engine's image never changes. */
  private engines = new Map<string, Engine>();
  /** What the log last said about the services, and about the engines. */
  private lastServices = "";
  private lastEngines = "";
  /** One check at a time: with a slow Docker API, an older check could finish last. */
  private busy = false;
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
    const registers = [options.registry];
    new Gauge({
      name: "aceswarm_engine_images",
      help:
        "Running engines by the AceSwarm version of their image (unknown: an image that doesn't say); " +
        "an engine keeps its image until the controller replaces it with a new engine",
      labelNames: ["version", "commit"],
      registers,
      collect(this: Gauge<"version" | "commit">) {
        this.reset();
        const counts = new Map<string, { version: string; commit: string; count: number }>();
        for (const { version, commit, count } of view().engines) {
          const entry = counts.get(`${version} ${commit}`) ?? { version, commit, count: 0 };
          entry.count += count;
          counts.set(`${version} ${commit}`, entry);
        }
        for (const { version, commit, count } of counts.values()) {
          this.set({ version, commit }, count);
        }
      },
    });
    new Gauge({
      name: "aceswarm_engine_image_info",
      help:
        "1 for the AceSwarm version of the image new engines start from (ENGINE_IMAGE; unknown: an image " +
        "that doesn't say); no value while there is no image of that name",
      labelNames: ["version", "commit"],
      registers,
      collect(this: Gauge<"version" | "commit">) {
        this.reset();
        const image = view().engineImage;
        if (image !== null) {
          this.set(image, 1);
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

  /**
   * Asks every part once, unless the last check still runs. Never throws: a part that can't be
   * asked keeps what it said last.
   */
  async check(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      await Promise.all(this.options.services.map(async ({ service, url }) => this.askService(service, url)));
      try {
        await this.findEngines();
      } catch (error) {
        this.logger.debug({ err: error }, "could not list the engines' versions");
      }
      this.report();
    } finally {
      this.busy = false;
    }
  }

  view(): VersionsView {
    const { own } = this.options;
    const counts = new Map<string, VersionsView["engines"][number]>();
    for (const engine of this.engines.values()) {
      const { version, commit } = engine.build;
      const current = this.isCurrent(engine);
      const key = `${version} ${commit} ${String(current)}`;
      const entry = counts.get(key) ?? { version, commit, current, count: 0 };
      entry.count += 1;
      counts.set(key, entry);
    }
    return {
      version: own.version,
      commit: own.commit,
      services: [
        { service: "controller", version: own.version, commit: own.commit },
        ...this.options.services.map(({ service }) => {
          const build = this.services.get(service);
          return { service, version: build?.version ?? null, commit: build?.commit ?? "" };
        }),
      ],
      engineImage: this.image === undefined ? null : { ...this.image.build },
      engines: counts
        .values()
        .toArray()
        .toSorted(
          (a, b) =>
            a.version.localeCompare(b.version) ||
            a.commit.localeCompare(b.commit) ||
            Number(a.current) - Number(b.current),
        ),
    };
  }

  /**
   * Whether an engine runs the engine image. Without the image (not pulled yet) or the engine's
   * image id, an engine of the controller's build counts as current.
   */
  private isCurrent(engine: Engine): boolean {
    return this.image === undefined || engine.imageId === ""
      ? sameBuild(this.options.own, engine.build)
      : engine.imageId === this.image.id;
  }

  private async askService(service: VersionedService, url: string): Promise<void> {
    try {
      const answer = await this.fetchVersion(url);
      this.services.set(service, { version: answer.version, commit: answer.commit });
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) {
        // A service from before versions has no /version.
        this.services.set(service, { version: "unknown", commit: "" });
        return;
      }
      this.logger.debug({ err: error, service }, "could not ask a service for its version");
    }
  }

  private async findEngines(): Promise<void> {
    const { docker, stack, engineImage } = this.options;
    const image = await docker.inspectImage(engineImage);
    this.image = image === undefined ? undefined : { id: imageId(image.Id), build: buildOf(image.Config?.Env ?? []) };
    const containers = await docker.listContainers({ [STACK_LABEL]: stack, [ROLE_LABEL]: "engine" });
    const found = new Map<string, Engine>();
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
        found.set(container.Id, { build: buildOf(details.Config.Env ?? []), imageId: imageId(container.ImageID) });
      }
    }
    this.engines = found;
  }

  /**
   * Logs when the parts that run another build than the controller change: the services and the
   * engine image as a warning, since they are only known to work with parts of the same version.
   * Engines that still run an older image are expected for a while after an update, so they are
   * logged when their builds change, and only as info. An engine image of the admin's own, which
   * doesn't say its version, is left out.
   */
  private report(): void {
    const { own } = this.options;
    const view = this.view();
    const services = view.services
      .filter((entry) => entry.version !== null && !sameBuild(own, { version: entry.version, commit: entry.commit }))
      .map((entry) => `${entry.service} ${buildLabel({ version: entry.version ?? "", commit: entry.commit })}`);
    const image = view.engineImage;
    if (image !== null && image.version !== "unknown" && !sameBuild(own, image)) {
      services.push(`engine image ${buildLabel(image)}`);
    }
    const others = services.join(", ");
    if (others !== this.lastServices) {
      this.lastServices = others;
      if (others === "") {
        this.logger.info({ version: buildLabel(own) }, "every service runs this version");
      } else {
        this.logger.warn(
          { version: buildLabel(own), others },
          "parts of AceSwarm run another version: only parts of the same version are known to work together",
        );
      }
    }
    const engines = [...new Set(view.engines.filter((entry) => !entry.current).map((entry) => buildLabel(entry)))].join(
      ", ",
    );
    if (engines === this.lastEngines) {
      return;
    }
    this.lastEngines = engines;
    if (engines === "") {
      this.logger.info({ version: buildLabel(own) }, "every engine runs the engine image");
    } else {
      this.logger.info(
        { version: buildLabel(own), others: engines },
        "engines of an older engine image run: each moves to the engine image when the controller replaces it " +
          "with a new engine",
      );
    }
  }
}

function envValue(env: readonly string[], name: string): string | undefined {
  const entry = env.find((line) => line.startsWith(`${name}=`));
  const value = entry?.slice(name.length + 1).trim();
  return value === undefined || value === "" ? undefined : value;
}
