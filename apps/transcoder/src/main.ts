import { createLogger } from "@aceswarm/shared/logger";
import { createService, runService } from "@aceswarm/shared/service";
import { HANDOVER_TIMEOUT_SECONDS } from "@aceswarm/shared/settings";
import {
  AUDIO_BITRATE_KBPS,
  HLS_DIR,
  INPUT_TIMEOUT_SECONDS,
  loadConfig,
  PLAYLIST_SIZE,
  PORT,
  previewMode,
  SEGMENT_SECONDS,
  THUMBNAIL_INTERVAL_SECONDS,
} from "./config.ts";
import { DEFAULT_LIVE_EDGE_SETTINGS } from "./live-edge.ts";
import { registerRoutes } from "./routes.ts";
import { PipelineManager } from "./server.ts";

const config = loadConfig();
const logger = createLogger("transcoder");
const service = createService({ name: "transcoder", logger, blockedClients: [config.ENGINE_IP_RANGE] });

const manager = new PipelineManager(
  service,
  {
    hlsDir: HLS_DIR,
    ffmpegPath: "ffmpeg",
    handoverTimeoutMs: HANDOVER_TIMEOUT_SECONDS * 1000,
    liveEdge: { ...DEFAULT_LIVE_EDGE_SETTINGS, staleAfterMs: config.STALE_SOURCE_SECONDS * 1000 },
    stuck: {
      fullOutputStallMs: config.FULL_OUTPUT_STALL_SECONDS * 1000,
      maxMemoryGrowthBytes: config.FFMPEG_MAX_MEMORY_GROWTH_MB * 1024 * 1024,
    },
    originalVideo: config.ORIGINAL_VIDEO,
    plan: {
      previewMode: previewMode(config),
      previewHeight: config.PREVIEW_HEIGHT,
      previewFps: config.PREVIEW_FPS,
      previewBitrateKbps: config.PREVIEW_BITRATE_KBPS,
      audioBitrateKbps: AUDIO_BITRATE_KBPS,
      originalAudio: config.ORIGINAL_AUDIO_TRACKS,
      segmentSeconds: SEGMENT_SECONDS,
      playlistSize: PLAYLIST_SIZE,
      thumbnailIntervalSeconds: THUMBNAIL_INTERVAL_SECONDS,
      inputTimeoutSeconds: INPUT_TIMEOUT_SECONDS,
    },
  },
  logger,
);

await manager.clean();
registerRoutes(service, manager);
await runService(service, PORT, logger, () => manager.stopAll());
logger.info({ port: PORT, previewMode: previewMode(config) }, "transcoder ready");
// After the old output is gone, and without holding the start up: it takes ffmpeg a few seconds.
await manager.prepareSlate();
