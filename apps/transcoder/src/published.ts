import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "@aceswarm/shared/logger";
import { VARIANTS, type Generation, type Output, type Variant } from "./generation.ts";
import type { PipelineEvents } from "./pipeline-settings.ts";
import { parseMediaPlaylist, segmentIndex, VirtualPlaylist, type PlaylistSegment } from "./playlist.ts";

/**
 * A stream's playlists, and what each of its ffmpeg runs may add to them (see `Pipeline`).
 *
 * Besides the two the page plays, it follows the broadcast's video as it is, for players outside
 * the page (see `PipelineEvents.originalSegment`): a run that re-encodes the video for browsers
 * writes it to an output of its own (see `Generation.original`), and a run that copies the video
 * has it in its full output. It only tells of those segments, in the order players may get them:
 * the playlist that lists them is kept elsewhere (see `ExternalPlaylist`).
 *
 * A run whose full output browsers can't play (one that copies HEVC while its stream doesn't run
 * in full, see `SourceFeeds.inFull`) adds nothing to the full playlist, which players of it would
 * fail on: its segments are the broadcast's video as it is alone. Its video counts all the same.
 */
export class Published {
  readonly playlists: Record<Variant, VirtualPlaylist>;
  /** Takes the segments of the broadcast's video as it is, run after run, as `playlists.full` takes the full output's. */
  private readonly original: VirtualPlaylist;
  private readonly now: () => number;
  private readonly logger: Logger;
  private readonly onShown: (generation: Generation) => void;
  private readonly fullPlays: (generation: Generation) => boolean;

  /**
   * `onShown`: a run's first segment is in the full output's playlist, so players can get its video
   * (or would be, if browsers played it: see `fullPlays`). `fullPlays`: whether browsers play the
   * run's full output; every run's do unless told otherwise.
   */
  constructor(
    playlistSize: number,
    events: Pick<PipelineEvents, "fullSegment" | "originalSegment">,
    now: () => number,
    logger: Logger,
    onShown: (generation: Generation) => void,
    fullPlays: (generation: Generation) => boolean = () => true,
  ) {
    this.playlists = {
      full: new VirtualPlaylist(playlistSize, events.fullSegment),
      preview: new VirtualPlaylist(playlistSize),
    };
    this.original = new VirtualPlaylist(playlistSize, events.originalSegment);
    this.now = now;
    this.logger = logger;
    this.onShown = onShown;
    this.fullPlays = fullPlays;
  }

  /** Adds the segments the generation may publish to the playlists, while it is `still` the one to. */
  async publish(generation: Generation, still: () => boolean): Promise<void> {
    for (const output of generation.outputs) {
      const segments = await this.publishable(generation, output);
      if (segments.length === 0 || !still()) {
        continue;
      }
      const prefix = `../g${String(generation.number)}/${output}/`;
      const now = this.now();
      if (output !== "original") {
        const listed = output !== "full" || this.fullPlays(generation);
        const added = listed
          ? this.playlists[output].append(generation.number, segments, prefix, now)
          : segments.length;
        if (output === "full" && !listed && !generation.published) {
          // What the page's playlist still lists is the last run's, which players could play: a
          // player that opens the stream now would start on it, and stop where it ends. Without
          // it, the page gets no playlist, and asks again until the new run's is there.
          this.playlists.full.expire(Infinity);
        }
        if (output === "full" && added > 0 && !generation.published) {
          // Its video counts from now on: players can get it. A run that has no frame of its own
          // yet leaves the last one it carries, if any (see `Pipeline.swap`, and
          // `Generation.takeOver`): a segment alone is no video, it may hold nothing but sound.
          generation.published = true;
          this.onShown(generation);
        }
      }
      if (output === (generation.original ? "original" : "full")) {
        this.original.append(generation.number, segments, prefix, now);
      }
    }
  }

  /**
   * Whether the generation's output may be published. The first time it may, it notes the last
   * segment of each output written until then: those came before its live edge was seen to move.
   */
  async openGate(generation: Generation): Promise<boolean> {
    if (!generation.publishing()) {
      return false;
    }
    if (generation.publishingSince === undefined) {
      generation.publishingSince = this.now();
      for (const output of generation.outputs) {
        const written = generation.watch === undefined ? [] : await this.segmentsOf(generation, output);
        generation.publishFrom[output] = Math.max(-1, ...written.map((segment) => segmentIndex(segment.uri)));
      }
      if (generation.watch !== undefined) {
        this.logger.info(
          { generation: generation.number, liveEdge: generation.watch.edge.view() },
          "live edge moves; publishing",
        );
      }
    }
    return true;
  }

  /** The segments of an output it wrote since its output may be published. */
  async publishable(generation: Generation, output: Output): Promise<PlaylistSegment[]> {
    const from = generation.publishFrom[output];
    const written = from === undefined ? [] : await this.segmentsOf(generation, output);
    return written.filter((segment) => segmentIndex(segment.uri) > (from ?? Infinity));
  }

  /** Published segments added before `before` leave the playlists. */
  expire(before: number): void {
    for (const variant of VARIANTS) {
      this.playlists[variant].expire(before);
    }
    this.original.expire(before);
  }

  private async segmentsOf(generation: Generation, output: Output): Promise<PlaylistSegment[]> {
    const text = await readFile(join(generation.directory, output, "index.m3u8"), "utf8").catch(() => "");
    return parseMediaPlaylist(text).segments;
  }
}
