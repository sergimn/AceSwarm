import type { ChildProcess } from "node:child_process";
import type { FfmpegPlan } from "./ffmpeg-args.ts";
import type { LiveEdgeSettings, WatchLiveEdge } from "./live-edge.ts";
import type { OnSegment } from "./playlist.ts";
import type { OpenSource, SourceRefusal, SourceStart } from "./source-reader.ts";
import type { MemoryReader, StuckLimits } from "./stuck-runs.ts";
import type { LayoutChangeKind } from "./ts-tables.ts";

/** What every ffmpeg run of a pipeline does, other than what each run decides for itself. */
export type PlanSettings = Omit<FfmpegPlan, "directory" | "fullMode" | "allFrames" | "midStream" | "original">;

export interface PipelineSettings {
  hlsDir: string;
  ffmpegPath: string;
  handoverTimeoutMs: number;
  plan: PlanSettings;
  /**
   * When a source's live edge counts as stale (see `LiveEdge`). Published segments older than its
   * `staleAfterMs` also leave the playlist, so a player never starts on old video.
   */
  liveEdge?: LiveEdgeSettings;
  /** When a run that goes on is stuck, and started again (see `StuckRuns`). */
  stuck?: StuckLimits;
  /**
   * Whether a run that re-encodes video browsers don't play also writes it as it is, for players
   * outside the page (see `Generation.original`): it does unless this is false.
   */
  originalVideo?: boolean;
}

export interface PipelineEvents {
  generationStarted: (id: string, reason: string) => void;
  /** A handover to `source` took over (`promoted`), or the pipeline gave up on it (`failed`). */
  handover: (id: string, result: "promoted" | "failed", source: string) => void;
  /**
   * The broadcast changed the layout of the source players get, mid-stream, and ffmpeg followed
   * it: a new run took over (`new`), or the same one reads on over a move to other PIDs (`same`).
   */
  layoutChanged: (id: string, kind: LayoutChangeKind, run: "new" | "same") => void;
  /**
   * Players got the first frame after such a change, `ms` after the last one they got before it
   * (see `Generation.show`).
   */
  layoutGap: (id: string, ms: number) => void;
  /**
   * The engine's stream began to come from `source`, for a run of the stream (see `SourceStart`):
   * once for each time the pipeline opens a source.
   */
  sourceStarted?: (id: string, source: string, start: SourceStart) => void;
  /** The engine turned a reader of `source` away before any of its stream came (see `SourceRefusal`), each time. */
  sourceRefused?: (id: string, source: string, how: SourceRefusal) => void;
  /** The full output's playlist took a segment: players can get it from now on. */
  fullSegment?: OnSegment;
  /**
   * A segment of the broadcast's video as it is can be had from now on: one of a run's output of
   * it (see `Generation.original`), or of the full output of a run that copies the video there.
   */
  originalSegment?: OnSegment;
}

export type Spawner = (command: string, args: string[]) => ChildProcess;

/** What tests replace: how ffmpeg starts, the clock, and how a source is read and its live edge followed. */
export interface PipelineOptions {
  spawner?: Spawner | undefined;
  now?: () => number;
  watchLiveEdge?: WatchLiveEdge;
  openSource?: OpenSource | undefined;
  /** How much memory an ffmpeg process holds (see `StuckLimits.maxMemoryGrowthBytes`). */
  memoryOf?: MemoryReader;
}
