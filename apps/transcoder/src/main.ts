import { createLogger } from "@aceswarm/shared/logger";
import { createService, runService } from "@aceswarm/shared/service";
import { loadConfig, previewMode } from "./config.ts";
import { DEFAULT_LIVE_EDGE_SETTINGS } from "./live-edge.ts";
import { PipelineManager, registerRoutes } from "./server.ts";

const config = loadConfig();
const logger = createLogger("transcoder");
const service = createService({ name: "transcoder", logger, blockedClients: [config.ENGINE_IP_RANGE] });

const manager = new PipelineManager(
  service,
  {
    hlsDir: config.HLS_DIR,
    ffmpegPath: config.FFMPEG_PATH,
    handoverTimeoutMs: config.HANDOVER_TIMEOUT_SECONDS * 1000,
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
      fullTranscodeMaxHeight: config.FULL_TRANSCODE_MAX_HEIGHT,
      audioBitrateKbps: config.AUDIO_BITRATE_KBPS,
      originalAudio: config.ORIGINAL_AUDIO_TRACKS,
      segmentSeconds: config.SEGMENT_SECONDS,
      playlistSize: config.PLAYLIST_SIZE,
      thumbnailIntervalSeconds: config.THUMBNAIL_INTERVAL_SECONDS,
      inputTimeoutSeconds: config.INPUT_TIMEOUT_SECONDS,
    },
  },
  logger,
);

await manager.clean();
registerRoutes(service, manager);
await runService(service, config.PORT, logger, () => manager.stopAll());
logger.info({ port: config.PORT, previewMode: previewMode(config) }, "transcoder ready");
// After the old output is gone, and without holding the start up: it takes ffmpeg a few seconds.
await manager.prepareSlate();
