import type { StreamView } from "@aceswarm/shared/api-types";
import type { Gauge } from "@prometheus-io/client";

/*
 * The gauges of a stream that come from what the controller knows of it (its view), set at every
 * scrape by `ControllerMetrics`.
 */

/** When the stream's transport file was kept, for a stream that has one. */
export function setKeptAt(kept: Gauge<"stream">, stream: StreamView): void {
  if (stream.transportFileKeptAt !== null) {
    kept.set({ stream: stream.id }, Date.parse(stream.transportFileKeptAt) / 1000);
  }
}

/**
 * How long ago players could last get a new frame of a stream. A stopped stream keeps that time for
 * the UI, but it isn't expected to have video, so it has no age here. Nor has a stream that was
 * started (`since`) after its last frame: the time it spent disabled, or the stack spent down, is
 * no outage, and would dwarf every other stream's age until its first new frame.
 */
export function setFrameAge(gauge: Gauge<"stream">, stream: StreamView, now: number, since = 0): void {
  if (stream.lastFrameAt === null || stream.state === "stopped") {
    return;
  }
  const lastFrameAt = Date.parse(stream.lastFrameAt);
  if (lastFrameAt >= since) {
    gauge.set({ stream: stream.id }, Math.max(0, (now - lastFrameAt) / 1000));
  }
}

/** The countries of the peers sending the stream's engine data, with the engine they are the peers of. */
export function setCountries(gauge: Gauge<"stream" | "engine" | "country">, stream: StreamView): void {
  for (const country of stream.peers.countries) {
    gauge.set({ stream: stream.id, engine: stream.engine?.name ?? "", country: country.code }, country.count);
  }
}

/**
 * The live edge of the session a stream plays from: how old its newest data is, since when that
 * session's edge is the same, how far behind it the engine serves, and for how long the broadcast
 * sent nothing new. The last one is the stream's, not the session's: it goes on when a retry opens
 * a new session, whose own edge starts over (see `LiveEdgeView.quietSince`).
 */
export function setLiveEdgeGauges(
  gauges: Record<"age" | "unchanged" | "behind" | "quiet", Gauge<"stream">>,
  stream: StreamView,
  now: number,
): void {
  const edgeAt = stream.liveEdge?.edgeAt ?? null;
  const advancedAt = stream.liveEdge?.advancedAt ?? null;
  const quietSince = stream.liveEdge?.quietSince ?? null;
  const behind = stream.liveEdge?.behindSeconds ?? null;
  if (behind !== null) {
    gauges.behind.set({ stream: stream.id }, behind);
  }
  if (edgeAt !== null) {
    gauges.age.set({ stream: stream.id }, (now - Date.parse(edgeAt)) / 1000);
  }
  if (advancedAt !== null) {
    gauges.unchanged.set({ stream: stream.id }, Math.max(0, (now - Date.parse(advancedAt)) / 1000));
  }
  if (quietSince !== null) {
    gauges.quiet.set({ stream: stream.id }, Math.max(0, (now - Date.parse(quietSince)) / 1000));
  }
}

/**
 * The status of a stream's session as a label: what the engine says, which is a short word
 * ("prebuf", "dl"), or "other" for anything that is not, so that an answer of another kind can't
 * add a series for every value it has.
 */
export function engineStatusLabel(status: string): string {
  return /^[a-z][a-z0-9_-]{0,31}$/i.test(status) ? status.toLowerCase() : "other";
}

/** What the engine says of the session a stream plays from: its speeds, and what it is doing. */
export function setSessionGauges(
  gauges: { speed: Gauge<"stream" | "direction">; status: Gauge<"stream" | "status"> },
  stream: StreamView,
): void {
  if (stream.downloadKBps !== null) {
    gauges.speed.set({ stream: stream.id, direction: "down" }, stream.downloadKBps);
  }
  if (stream.uploadKBps !== null) {
    gauges.speed.set({ stream: stream.id, direction: "up" }, stream.uploadKBps);
  }
  if (stream.engineStatus !== null) {
    gauges.status.set({ stream: stream.id, status: engineStatusLabel(stream.engineStatus) }, 1);
  }
}
