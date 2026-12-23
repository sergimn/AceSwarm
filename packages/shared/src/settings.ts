/** What the controller and the transcoder have to agree on. */

/**
 * How the tiles get their previews (PREVIEW_MODE):
 * - `video`: smooth low-res live previews (ffmpeg decodes every frame).
 * - `keyframes`: live previews of the key frames only, about one a second; far cheaper on CPUs
 *   without a hardware H.264 decoder, such as the Raspberry Pi 5.
 * - `thumbnails`: no live previews, only a still picture of each stream; the cheapest.
 */
export const PREVIEW_MODES = ["video", "keyframes", "thumbnails"] as const;
export type PreviewMode = (typeof PREVIEW_MODES)[number];

/** How long a stream's new source may take to deliver video while the old one keeps playing. */
export const HANDOVER_TIMEOUT_SECONDS = 120;
