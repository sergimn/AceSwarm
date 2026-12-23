import type { Service } from "@aceswarm/shared/service";
import { Gauge } from "@prometheus-io/client";
import { z } from "zod";
import type { Gateway } from "./gateway.ts";
import { isIpv4 } from "@aceswarm/shared/ipv4";
import { PathNotAllowedError, UnknownPathError } from "./router.ts";

const ipSchema = z.string().refine(isIpv4, "not an IPv4 address");
const pathSchema = z.string().min(1).max(64);
const ipParams = z.object({ ip: ipSchema });
const assignBody = z.object({ path: pathSchema });
const syncBody = z.object({ assignments: z.array(z.object({ ip: ipSchema, path: pathSchema })) });
/** How long an assignment the controller stops mentioning survives (covers in-flight requests). */
const SYNC_GRACE_MS = 30_000;

export function registerMetrics(service: Service, gateway: Gateway): void {
  const registers = [service.registry];
  // The client calls collect() on every scrape; one gauge refreshes all of them. It is registered
  // before the gauges it fills, because a scrape reads each metric in turn: the ones before it
  // would show the previous scrape's values.
  const up = new Gauge<"path">({
    name: "aceswarm_path_up",
    help: "1 when the path passes its probes",
    labelNames: ["path"],
    registers,
    collect: () => {
      for (const gauge of [up, rtt, loss, score, engines]) {
        gauge.reset();
      }
      for (const path of gateway.paths()) {
        const labels = { path: path.id };
        up.set(labels, path.up ? 1 : 0);
        score.set(labels, path.score);
        if (path.rttMs !== null) {
          rtt.set(labels, path.rttMs / 1000);
        }
        if (path.loss !== null) {
          loss.set(labels, path.loss);
        }
        engines.set(labels, gateway.router.list().filter((assignment) => assignment.path === path.id).length);
      }
    },
  });
  const rtt = new Gauge({
    name: "aceswarm_path_rtt_seconds",
    help: "Probe round-trip time",
    labelNames: ["path"],
    registers,
  });
  const loss = new Gauge({
    name: "aceswarm_path_loss_ratio",
    help: "Probe packet loss (0-1)",
    labelNames: ["path"],
    registers,
  });
  const score = new Gauge({
    name: "aceswarm_path_score",
    help: "Path health score (0-1)",
    labelNames: ["path"],
    registers,
  });
  const engines = new Gauge({
    name: "aceswarm_path_engines",
    help: "Engines routed through each path",
    labelNames: ["path"],
    registers,
  });
}

export function registerRoutes(service: Service, gateway: Gateway): void {
  const { app } = service;

  app.get("/paths", () => gateway.paths());
  app.get("/policy", () => gateway.policy());
  app.get("/assignments", () => gateway.router.list());
  // What every engine exchanged with each of its peers, for the controller's metrics.
  app.get("/peer-traffic", () => gateway.peers.traffic());

  app.post("/reload", async () => {
    await gateway.reload();
    return gateway.paths();
  });

  // The controller's complete view of which engine uses which path, sent periodically. It restores
  // assignments after a gateway restart and removes the ones of engines that are gone.
  app.put("/assignments", async (request, reply) => {
    const body = syncBody.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({ error: "expected { assignments: [{ ip, path }] }" });
    }
    const rejected = await gateway.router.sync(body.data.assignments, SYNC_GRACE_MS);
    return { assignments: gateway.router.list(), rejected };
  });

  app.put("/assignments/:ip", async (request, reply) => {
    const params = ipParams.safeParse(request.params);
    const body = assignBody.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({ error: "expected PUT /assignments/<ipv4> with { path }" });
    }
    try {
      await gateway.router.assign(params.data.ip, body.data.path);
    } catch (error) {
      let status = 400;
      if (error instanceof UnknownPathError) {
        status = 404;
      } else if (error instanceof PathNotAllowedError) {
        status = 409;
      }
      return reply.code(status).send({ error: (error as Error).message });
    }
    return { ip: params.data.ip, path: body.data.path };
  });

  app.delete("/assignments/:ip", async (request, reply) => {
    const params = ipParams.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: "expected an IPv4 address" });
    }
    await gateway.router.unassign(params.data.ip);
    return reply.code(204).send();
  });

  app.get("/peers/:ip", async (request, reply) => {
    const params = ipParams.safeParse(request.params);
    return params.success
      ? gateway.peers.get(params.data.ip)
      : reply.code(400).send({ error: "expected an IPv4 address" });
  });
}
