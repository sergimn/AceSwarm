import { fastify, LogController, type FastifyBaseLogger, type FastifyInstance } from "fastify";
import { collectDefaultMetrics, Gauge, Registry } from "@prometheus-io/client";
import type { ServiceVersion } from "./api-types.ts";
import { inSubnet } from "./ipv4.ts";
import type { Logger } from "./logger.ts";
import { buildInfo, type BuildInfo } from "./version.ts";

export interface ServiceOptions {
  name: string;
  logger: Logger;
  /** Extra readiness check used by `/healthz`; return a message to report as unhealthy. */
  health?: () => string | undefined;
  bodyLimit?: number;
  /**
   * Networks whose clients get 403 for every request. Engines run third-party P2P software, so
   * services that share the engines network refuse it (an engine could otherwise ask the gateway
   * to move it off its VPN).
   */
  blockedClients?: readonly string[];
  /** The version the service runs; its image's by default. */
  build?: BuildInfo;
}

export interface Service {
  app: FastifyInstance;
  registry: Registry;
}

/**
 * Builds a Fastify instance with the endpoints every service exposes: `/healthz` for Docker
 * health checks, `/metrics` for Prometheus to scrape and `/version` for the controller to compare
 * with its own.
 */
export function createService(options: ServiceOptions): Service {
  const registry = new Registry();
  registry.setDefaultLabels({ service: options.name });
  collectDefaultMetrics({ register: registry });
  const build = options.build ?? buildInfo();
  new Gauge({
    name: "aceswarm_build_info",
    help: "1 for the version of AceSwarm the service runs, and the commit it was built from",
    labelNames: ["version", "commit"],
    registers: [registry],
  }).set({ version: build.version, commit: build.commit }, 1);

  const loggerInstance: FastifyBaseLogger = options.logger;
  const app = fastify({
    loggerInstance,
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: options.bodyLimit ?? 1_048_576,
  });

  const blocked = options.blockedClients ?? [];
  if (blocked.length > 0) {
    app.addHook("onRequest", async (request, reply) => {
      if (isBlockedClient(request.socket.remoteAddress, blocked, request.socket.localAddress)) {
        await reply.code(403).send({ error: "forbidden" });
      }
    });
  }

  app.get("/healthz", async (_request, reply) => {
    const problem = options.health?.();
    return problem === undefined ? { status: "ok" } : reply.code(503).send({ status: "unhealthy", problem });
  });

  app.get("/version", (): ServiceVersion => ({ service: options.name, ...build }));

  app.get("/metrics", async (_request, reply) => {
    const body = await registry.metrics();
    return reply.header("content-type", registry.contentType).send(body);
  });

  return { app, registry };
}

/**
 * True when the address (IPv4, or IPv4-mapped IPv6) is in one of the networks. A connection from
 * the service's own address (`localAddress`) is local, never blocked: rootless Podman forwards
 * published ports from inside the container, from whichever of its addresses the route picks,
 * which can be the one on the engines network. Engines can't open a connection from that address.
 */
export function isBlockedClient(
  address: string | undefined,
  networks: readonly string[],
  localAddress?: string,
): boolean {
  if (address === undefined || address === localAddress) {
    return false;
  }
  const ipv4 = address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
  return networks.some((network) => inSubnet(ipv4, network));
}

/**
 * How long a service may take to shut down before it exits anyway. Docker and Podman kill a
 * container that hasn't stopped 10 seconds after SIGTERM.
 */
export const SHUTDOWN_TIMEOUT_MS = 5000;

export interface ShutdownOptions {
  timeoutMs?: number;
  /** Ends the process (tests pass their own). */
  exit?: (code: number) => void;
}

/**
 * Runs the service's own shutdown, then closes its server, then exits. Exits anyway after
 * `timeoutMs`, so a step that hangs never gets the container killed.
 */
export async function shutDown(
  service: Service,
  logger: Logger,
  onShutdown: () => Promise<void>,
  options: ShutdownOptions = {},
): Promise<void> {
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const timeoutMs = options.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  let exited = false;
  const exitOnce = (): void => {
    if (exited) {
      return;
    }
    exited = true;
    exit(0);
  };
  const timer = setTimeout(() => {
    logger.warn({ timeoutMs }, "shutdown is taking too long; exiting now");
    exitOnce();
  }, timeoutMs);
  timer.unref();
  try {
    await onShutdown();
    await service.app.close();
  } catch (error) {
    logger.error({ err: error }, "error during shutdown");
  } finally {
    clearTimeout(timer);
    exitOnce();
  }
}

/** Starts listening and wires SIGTERM/SIGINT to a graceful shutdown (see `shutDown`). */
export async function runService(
  service: Service,
  port: number,
  logger: Logger,
  onShutdown: () => Promise<void> = () => Promise.resolve(),
): Promise<void> {
  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    logger.info({ signal }, "shutting down");
    void shutDown(service, logger, onShutdown);
  };
  process.once("SIGTERM", () => {
    stop("SIGTERM");
  });
  process.once("SIGINT", () => {
    stop("SIGINT");
  });
  await service.app.listen({ port, host: "0.0.0.0" });
}
