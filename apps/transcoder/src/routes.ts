import { createReadStream } from "node:fs";
import type { Service } from "@aceswarm/shared/service";
import { z } from "zod";
import { VARIANTS, type Variant } from "./pipeline.ts";
import { EXTERNAL_PLAYLISTS, type PipelineManager } from "./server.ts";
import { SLATE_NAME } from "./slate.ts";

const idParams = z.object({ id: z.string().regex(/^[a-z0-9]{6,32}$/) });
const httpUrl = z.url({ protocol: /^https?$/ });
const startBody = z.object({ source: httpUrl, stat: httpUrl.optional(), inFull: z.boolean().optional() });
const inFullBody = z.object({ inFull: z.boolean() });
const startQuery = z.object({ handover: z.enum(["true", "false"]).default("false") });
/** A stream has a standby on at most a few other paths; the limit only guards against mistakes. */
const standbySource = z.union([httpUrl, z.object({ source: httpUrl, stat: httpUrl.optional() })]);
const standbysBody = z.object({ sources: z.array(standbySource).max(16) });
/** The transcoder's HTTP API: the controller's, and the playlists and segments players get through it. */
export function registerRoutes(service: Service, manager: PipelineManager): void {
  const { app } = service;

  app.get("/pipelines", () => manager.list());

  app.get("/pipelines/:id", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const pipeline = params.success ? manager.get(params.data.id) : undefined;
    return pipeline === undefined ? reply.code(404).send({ error: "pipeline not found" }) : pipeline.status();
  });

  app.put("/pipelines/:id", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = startBody.safeParse(request.body);
    const query = startQuery.safeParse(request.query);
    return params.success && body.success && query.success
      ? manager.start(
          params.data.id,
          body.data.source,
          query.data.handover === "true",
          body.data.stat,
          body.data.inFull,
        )
      : reply.code(400).send({ error: "expected /pipelines/:id?handover=bool with { source, stat?, inFull? }" });
  });

  app.put("/pipelines/:id/in-full", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = inFullBody.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({ error: "expected /pipelines/:id/in-full with { inFull }" });
    }
    return manager.setInFull(params.data.id, body.data.inFull)
      ? reply.code(204).send()
      : reply.code(404).send({ error: "pipeline not found" });
  });

  app.get("/standbys/:id", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const status = params.success ? manager.standbyStatus(params.data.id) : undefined;
    return status ?? reply.code(404).send({ error: "no pipeline and no standby readers" });
  });

  app.put("/standbys/:id", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = standbysBody.safeParse(request.body);
    return params.success && body.success
      ? manager.setStandbys(params.data.id, body.data.sources)
      : reply.code(400).send({ error: "expected /standbys/:id with { sources }" });
  });

  app.delete("/pipelines/:id", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    return params.success && (await manager.stop(params.data.id))
      ? reply.code(204).send()
      : reply.code(404).send({ error: "pipeline not found" });
  });

  app.get("/hls/:id/:variant/index.m3u8", async (request, reply) => {
    const { id, variant } = request.params as { id: string; variant: string };
    const external = idParams.safeParse({ id }).success
      ? EXTERNAL_PLAYLISTS.find((name) => name === variant)
      : undefined;
    const pipeline = manager.get(id);
    if (external === undefined && (pipeline === undefined || !VARIANTS.includes(variant as Variant))) {
      return reply.code(404).send({ error: "no such stream" });
    }
    const playlist =
      external === undefined
        ? await pipeline?.playlist(variant as Variant)
        : await manager.externalPlaylist(id, undefined, external);
    if (playlist === undefined) {
      return reply.code(404).send({ error: "no segments yet" });
    }
    return reply
      .header("content-type", "application/vnd.apple.mpegurl")
      .header("cache-control", "no-cache")
      .send(playlist);
  });

  app.get("/hls/:id/thumbnail.jpg", async (request, reply) => {
    const { id } = request.params as { id: string };
    const path = manager.get(id)?.thumbnailPath();
    return path === undefined
      ? reply.code(404).send({ error: "no thumbnail yet" })
      : reply.header("content-type", "image/jpeg").header("cache-control", "no-cache").send(createReadStream(path));
  });

  app.get(`/hls/:id/${SLATE_NAME}/:file`, async (request, reply) => {
    const { id, file = "" } = request.params as Partial<Record<string, string>>;
    const path = idParams.safeParse({ id }).success ? manager.slatePath(file) : undefined;
    if (path === undefined) {
      return reply.code(404).send({ error: "segment not found" });
    }
    return reply
      .header("content-type", "video/mp2t")
      .header("cache-control", "max-age=60")
      .send(createReadStream(path));
  });

  app.get("/hls/:id/:generation/:variant/:file", async (request, reply) => {
    const { id = "", generation = "", variant = "", file = "" } = request.params as Partial<Record<string, string>>;
    const path = manager.get(id)?.segmentPath(generation, variant, file);
    if (path === undefined) {
      return reply.code(404).send({ error: "segment not found" });
    }
    return reply
      .header("content-type", "video/mp2t")
      .header("cache-control", "max-age=60")
      .send(createReadStream(path));
  });
}
