export const CLIP_MODES = ["balanced", "question", "story"] as const;

export type ClipMode = (typeof CLIP_MODES)[number];

export const DEFAULT_CLIP_MODE: ClipMode = "balanced";

// Unknown values fall back to "balanced" — mirrors the backend's handling of
// the clip_mode request field.
export function normalizeClipMode(mode: unknown): ClipMode {
  return CLIP_MODES.includes(mode as ClipMode)
    ? (mode as ClipMode)
    : DEFAULT_CLIP_MODE;
}
