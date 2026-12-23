import { existsSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import fastifyStatic from "@fastify/static";
import { MAX_ACE_ID_LIST_LENGTH, parseAceIdList, parseOneAceId } from "@aceswarm/shared/ace-id-list";
import {
  REQUESTABLE_MODES,
  type BulkAddResponse,
  type BulkAddResult,
  type SettingsPatch,
  type VersionsView,
} from "@aceswarm/shared/api-types";
import { describeError } from "@aceswarm/shared/http";
import { IPTV_PLAYLIST_FILE, IPTV_PLAYLIST_PATH } from "@aceswarm/shared/iptv";
import type { Service } from "@aceswarm/shared/service";
import { toProfileName } from "@aceswarm/shared/wireguard";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { HyperactiveNotAllowedError } from "./activity-modes.ts";
import { externalPlaylistStream, pagePlaylistStream } from "./hls-urls.ts";
import { iptvPlaylist, requestOrigin } from "./iptv.ts";
import { NetworkPolicyError, UnknownPathError, type Orchestrator } from "./orchestrator.ts";
import { DuplicateStreamError, STREAM_NAME_MAX_LENGTH, type NewStream } from "./stream-store.ts";
import { describeDevice } from "./viewers.ts";
import { InvalidProfileError } from "./wireguard-store.ts";

const newStreamSchema = z.object({
  aceId: z.string().min(1).max(300),
  name: z.string().max(STREAM_NAME_MAX_LENGTH).optional(),
});

const bulkStreamsSchema = z
  .object({
    text: z.string().min(1).max(MAX_ACE_ID_LIST_LENGTH),
    enabled: z.boolean().optional(),
  })
  .strict();

/** How much of a line a bulk result repeats: enough to recognise it, whatever its length. */
const RESULT_TEXT_LENGTH = 200;

const patchStreamSchema = z
  .object({
    name: z.string().trim().min(1).max(STREAM_NAME_MAX_LENGTH).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

const profileSchema = z.object({
  name: z.string().min(1).max(64),
  config: z.string().min(1).max(16_384),
});

const networkSchema = z.object({ wireguardOnly: z.boolean() }).strict();

const settingsSchema = z
  .object({
    // AceSwarm falls asleep by itself (NORMAL_TIMEOUT); "normal" wakes it up.
    mode: z.enum(REQUESTABLE_MODES).optional(),
    favouritePath: z.string().min(1).max(64).nullable().optional(),
  })
  .strict();

const streamIdSchema = z.string().regex(/^[a-z0-9]{6,32}$/);
const viewerSchema = z.object({ stream: streamIdSchema.nullable() }).strict();
/** Random ids that players make up for one visit. */
const viewerParams = z.object({ viewer: z.string().regex(/^[a-z0-9]{8,32}$/) });

const idParams = z.object({ id: streamIdSchema });
const nameParams = z.object({ name: z.string().min(1).max(64) });

const HOP_HEADERS = ["content-type", "content-length", "cache-control", "last-modified"];

function badRequest(reply: FastifyReply, error: string, details?: string[]): FastifyReply {
  return reply.code(400).send(details === undefined ? { error } : { error, details });
}

export interface ServerOptions {
  uiDir: string;
  transcoderUrl: string;
  eventIntervalMs?: number;
  /**
   * Resolves once the orchestrator has started. API requests wait for it, and so does the playlist
   * for IPTV apps, so they never see an empty stream list; the HLS proxy doesn't, so players get
   * their segments back as soon as a restarted controller listens.
   */
  ready?: Promise<void>;
  /** The version of every part of AceSwarm (see `VersionCheck`). */
  versions?: () => VersionsView;
  /** The page's player asked for a stream's full playlist (see `Viewers.pagePlaylist`). */
  pagePlaylist?: (stream: string) => void;
}

/** Registers the REST API, the live event stream, the HLS proxy, the playlist for IPTV apps and the static UI. */
export async function registerRoutes(
  service: Service,
  orchestrator: Orchestrator,
  options: ServerOptions,
): Promise<FastifyInstance> {
  const { app } = service;
  const ready = options.ready;
  if (ready !== undefined) {
    app.addHook("onRequest", async (request) => {
      if (request.url.startsWith("/api/")) {
        await ready;
      }
    });
  }

  app.get("/api/snapshot", () => orchestrator.snapshot());
  const versions = options.versions;
  if (versions !== undefined) {
    app.get("/api/versions", () => versions());
  }
  app.get("/api/streams", () => orchestrator.snapshot().streams);

  app.post("/api/streams", async (request, reply) => {
    const parsed = newStreamSchema.safeParse(request.body);
    if (!parsed.success) {
      return badRequest(reply, "expected { aceId, name? }");
    }
    // The dialog reads the text with the same function before it sends it.
    const ace = parseOneAceId(parsed.data.aceId);
    if (typeof ace === "string") {
      return badRequest(
        reply,
        ace === "several"
          ? "that names more than one stream: send them as a list to POST /api/streams/bulk"
          : "that does not look like an Acestream ID or infohash (40 hex characters, an acestream:// or a magnet link)",
      );
    }
    try {
      const stream = await orchestrator.addStream({
        aceId: ace.id,
        isInfohash: ace.isInfohash,
        name: parsed.data.name,
      });
      return await reply.code(201).send(stream);
    } catch (error) {
      if (error instanceof DuplicateStreamError) {
        return reply.code(409).send({ error: error.message });
      }
      throw error;
    }
  });

  // A pasted list, one stream per line. Every line gets its own result, so a line that is no
  // stream, or one that is in the list already, doesn't keep the others from being added.
  app.post("/api/streams/bulk", async (request, reply) => {
    const parsed = bulkStreamsSchema.safeParse(request.body);
    if (!parsed.success) {
      return badRequest(
        reply,
        `expected { text, enabled? }, with a list of at most ${String(MAX_ACE_ID_LIST_LENGTH)} characters in text`,
      );
    }
    const entries = parseAceIdList(parsed.data.text);
    const enabled = parsed.data.enabled ?? true;
    // Each identifier once, at the line that has it first.
    const fresh: NewStream[] = [];
    for (const entry of entries) {
      if (entry.ace !== undefined && entry.repeats === undefined) {
        fresh.push({ aceId: entry.ace.id, isInfohash: entry.ace.isInfohash, enabled });
      }
    }
    const added = await orchestrator.addStreams(fresh);
    const outcomes = new Map(added.map((outcome, index) => [fresh[index]?.aceId, outcome] as const));
    const results = entries.map((entry): BulkAddResult => {
      const outcome = entry.ace === undefined ? undefined : outcomes.get(entry.ace.id);
      const isNew = outcome?.added === true && entry.repeats === undefined;
      return {
        line: entry.line,
        text: entry.text.slice(0, RESULT_TEXT_LENGTH),
        status: outcome === undefined ? "invalid" : isNew ? "added" : "duplicate",
        aceId: entry.ace?.id ?? null,
        stream: outcome?.stream ?? null,
        repeatsLine: entry.repeats ?? null,
      };
    });
    const count = (status: BulkAddResult["status"]): number =>
      results.filter((result) => result.status === status).length;
    const response: BulkAddResponse = {
      results,
      added: count("added"),
      duplicates: count("duplicate"),
      invalid: count("invalid"),
    };
    return response;
  });

  app.patch("/api/streams/:id", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    const body = patchStreamSchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return badRequest(reply, "expected { name?, enabled? }");
    }
    const patch: { name?: string; enabled?: boolean } = {};
    if (body.data.name !== undefined) {
      patch.name = body.data.name;
    }
    if (body.data.enabled !== undefined) {
      patch.enabled = body.data.enabled;
    }
    const stream = await orchestrator.updateStream(params.data.id, patch);
    return stream ?? reply.code(404).send({ error: "stream not found" });
  });

  app.delete("/api/streams/:id", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    return params.success && (await orchestrator.removeStream(params.data.id))
      ? reply.code(204).send()
      : reply.code(404).send({ error: "stream not found" });
  });

  app.post("/api/streams/:id/restart", async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (params.success && orchestrator.restartStream(params.data.id)) {
      return reply.code(202).send({ status: "restarting" });
    }
    // Say what the UI says: a disabled stream has no run to restart, an unknown one doesn't exist.
    const stream = params.success ? orchestrator.getStream(params.data.id) : undefined;
    const error =
      stream === undefined ? "stream not found" : stream.enabled ? "stream not running" : "stream is disabled";
    return reply.code(404).send({ error });
  });

  app.get("/api/paths", () => orchestrator.snapshot().paths);
  app.get("/api/network", () => orchestrator.networkPolicy());

  app.patch("/api/network", async (request, reply) => {
    const parsed = networkSchema.safeParse(request.body);
    if (!parsed.success) {
      return badRequest(reply, "expected { wireguardOnly }");
    }
    try {
      return await orchestrator.setNetworkPolicy(parsed.data);
    } catch (error) {
      if (error instanceof NetworkPolicyError) {
        return reply.code(409).send({ error: error.message });
      }
      throw error;
    }
  });

  app.get("/api/settings", () => orchestrator.getSettings());

  app.patch("/api/settings", async (request, reply) => {
    const parsed = settingsSchema.safeParse(request.body);
    if (!parsed.success) {
      return badRequest(reply, `expected { mode?, favouritePath? }, with mode one of ${REQUESTABLE_MODES.join(", ")}`);
    }
    const patch: SettingsPatch = {};
    if (parsed.data.mode !== undefined) {
      patch.mode = parsed.data.mode;
    }
    if (parsed.data.favouritePath !== undefined) {
      patch.favouritePath = parsed.data.favouritePath;
    }
    if (Object.keys(patch).length === 0) {
      return orchestrator.getSettings();
    }
    try {
      return await orchestrator.updateSettings(patch);
    } catch (error) {
      if (error instanceof UnknownPathError) {
        return badRequest(reply, error.message);
      }
      if (error instanceof HyperactiveNotAllowedError) {
        return reply.code(403).send({ error: error.message });
      }
      throw error;
    }
  });

  // The sleeping screen's Wake up: Normal if AceSwarm is asleep, and nothing otherwise, so that a
  // page that still showed that screen never ends Hyperactive that someone turned on meanwhile.
  app.post("/api/wake", async (_request, reply) => {
    await orchestrator.wake();
    return reply.code(204).send();
  });

  // Players report the stream they show full screen about once a minute, and `null` once they
  // close it or the page goes away.
  app.post("/api/viewers/:viewer", async (request, reply) => {
    const params = viewerParams.safeParse(request.params);
    const body = viewerSchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return badRequest(reply, "expected { stream } (a stream id or null)");
    }
    const known = orchestrator.reportViewer(
      params.data.viewer,
      body.data.stream,
      describeDevice(request.headers["user-agent"]),
    );
    return known ? reply.code(204).send() : reply.code(404).send({ error: "stream not found" });
  });

  app.get("/api/viewers", () => orchestrator.viewers());

  app.get("/api/wireguard", () => orchestrator.listProfiles());

  app.post("/api/wireguard", async (request, reply) => {
    const parsed = profileSchema.safeParse(request.body);
    if (!parsed.success) {
      return badRequest(reply, "expected { name, config }");
    }
    try {
      const profile = await orchestrator.saveProfile(toProfileName(parsed.data.name), parsed.data.config);
      return await reply.code(201).send(profile);
    } catch (error) {
      if (error instanceof InvalidProfileError) {
        return badRequest(reply, "invalid WireGuard profile", error.problems);
      }
      throw error;
    }
  });

  app.delete("/api/wireguard/:name", async (request, reply) => {
    const params = nameParams.safeParse(request.params);
    try {
      return params.success && (await orchestrator.removeProfile(params.data.name))
        ? await reply.code(204).send()
        : await reply.code(404).send({ error: "profile not found" });
    } catch (error) {
      if (error instanceof NetworkPolicyError) {
        return reply.code(409).send({ error: error.message });
      }
      throw error;
    }
  });

  // Open event streams. They never end on their own, and closing the server waits for every
  // request: they end first, and the browsers reconnect to the next run.
  const eventStreams = new Set<ServerResponse>();
  app.addHook("preClose", (done) => {
    for (const response of eventStreams) {
      response.end();
    }
    eventStreams.clear();
    done();
  });

  app.get("/api/events", (request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const send = (): void => {
      reply.raw.write(`event: snapshot\ndata: ${JSON.stringify(orchestrator.snapshot())}\n\n`);
    };
    send();
    const timer = setInterval(send, options.eventIntervalMs ?? 2000);
    eventStreams.add(reply.raw);
    request.raw.on("close", () => {
      clearInterval(timer);
      eventStreams.delete(reply.raw);
    });
  });

  // HLS playlists and segments come from the transcoder; proxying keeps a single origin for the
  // browser and avoids exposing the transcoder.
  app.get("/hls/*", async (request, reply) => {
    let target: URL;
    try {
      target = new URL(`${options.transcoderUrl}${request.url}`);
    } catch (error) {
      return reply.code(502).send({ error: describeError(error) });
    }
    // Only the transcoder's HLS files are for the browser: not an address that `..` takes past them.
    if (!target.pathname.startsWith("/hls/")) {
      return reply.code(404).send({ error: "not found" });
    }
    // The transcoder has its two playlists for players outside the page (`external` and `original`,
    // see `hlsUrls`) for any stream it is asked about, with the slate until the stream has video (a
    // player may ask before the stream's pipeline is there). Which streams there are is known here:
    // only an enabled one has those playlists. The address is read as the transcoder will read it,
    // so that it can't be written past this.
    const external = externalPlaylistStream(target.pathname);
    if (external !== undefined && request.method === "GET") {
      // Asleep, a player that asks for a stream's playlist wakes AceSwarm up, and gets the slate
      // until the stream has video. One that only asks about it doesn't (HEAD), as it doesn't count.
      await orchestrator.wakeForPlayer(external, request.ip, request.headers["user-agent"]);
    }
    if (external !== undefined && !orchestrator.hasExternalPlaylist(external)) {
      return reply.code(404).send({ error: "no such stream" });
    }
    // The page's player keeps asking for the full playlist while it plays, the page hidden or not,
    // and while the stream has none yet (see `Viewers.pagePlays`). Only a stream there is counts.
    const page = pagePlaylistStream(target.pathname);
    const { pagePlaylist } = options;
    if (page !== undefined && request.method === "GET" && pagePlaylist && orchestrator.hasExternalPlaylist(page)) {
      pagePlaylist(page);
    }
    let upstream: Response;
    try {
      upstream = await fetch(target, { signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      return reply.code(502).send({ error: describeError(error) });
    }
    // A player outside the page reports nothing, and asks for its playlist every few seconds while
    // it plays: each one it gets counts it as a viewer. The page's playlists don't count: the
    // page reports itself.
    if (external !== undefined && upstream.ok && request.method === "GET") {
      orchestrator.reportExternalPlayer(external, request.ip, request.headers["user-agent"]);
    }
    reply.code(upstream.status);
    for (const header of HOP_HEADERS) {
      const value = upstream.headers.get(header);
      if (value !== null) {
        reply.header(header, value);
      }
    }
    return upstream.body === null
      ? reply.send()
      : reply.send(Readable.fromWeb(upstream.body as WebReadableStream<Uint8Array>));
  });

  // Every enabled stream in one list for an IPTV app, each with the address of its playlist for
  // players outside the page. The app asks for the list again to follow the streams, so the list is
  // made for each request, and nothing may keep a copy. It waits for the stream list as the API
  // does: an app that got an empty list from a controller that just started would drop its channels.
  app.get(IPTV_PLAYLIST_PATH, async (request, reply) => {
    await ready;
    const origin = requestOrigin(request.protocol, request.headers);
    if (origin === undefined) {
      return badRequest(
        reply,
        "the streams' addresses need the host the request came to, and its Host or X-Forwarded-Host header has none, or more than a host and a port",
      );
    }
    return reply
      .header("content-type", "audio/x-mpegurl; charset=utf-8")
      .header("content-disposition", `attachment; filename="${IPTV_PLAYLIST_FILE}"`)
      .header("cache-control", "no-store")
      .send(iptvPlaylist(orchestrator.snapshot().streams, origin));
  });

  if (existsSync(options.uiDir)) {
    await app.register(fastifyStatic, { root: options.uiDir, prefix: "/" });
  } else {
    app.log.warn({ uiDir: options.uiDir }, "UI build not found; only the API is served");
  }

  app.setErrorHandler((error, _request, reply) => {
    app.log.error({ err: error }, "request failed");
    void reply.code(500).send({ error: describeError(error) });
  });

  return app;
}
