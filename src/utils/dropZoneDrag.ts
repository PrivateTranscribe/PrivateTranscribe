/**
 * The Transcribe page's drop zone while a file is dragged over it.
 *
 * The highlight is drawn through the page status ("drag-active"), which
 * replaces whatever the page showed. A finished transcript renders only while
 * the status is "success", so a drag that passed over the page and went away
 * used to leave the status at "idle" and the transcript gone from the page,
 * with no way back to it. With History off, that was the only copy.
 *
 * So a drag remembers the status it replaced and hands it back when the file
 * leaves without a drop.
 */
export type UploadStatus =
  "idle" | "drag-active" | "processing" | "success" | "error" | "cancelled";

export type DropZoneState = {
  status: UploadStatus;
  /** What the page showed before the drag started, while one is going on. */
  beforeDrag: UploadStatus | null;
};

/** A file is dragged over the zone. A running transcription keeps its view. */
export function dragOverZone(state: DropZoneState): DropZoneState {
  if (state.status === "processing" || state.status === "drag-active") return state;
  return { status: "drag-active", beforeDrag: state.status };
}

/**
 * The drag ended without starting a run: the file left the zone, or the drop
 * held no file. The page shows what it showed before the drag.
 */
export function dragLeftZone(state: DropZoneState): DropZoneState {
  if (state.status !== "drag-active") return state;
  return { status: state.beforeDrag ?? "idle", beforeDrag: null };
}

/**
 * Whether a dragleave only moved onto one of the zone's own children. The
 * browser fires one each time the pointer crosses the icon or the heading, and
 * the drag is still over the zone.
 */
export function dragStaysInZone(
  zone: { contains(other: unknown): boolean } | null,
  relatedTarget: unknown
): boolean {
  return Boolean(zone && relatedTarget && zone.contains(relatedTarget));
}
