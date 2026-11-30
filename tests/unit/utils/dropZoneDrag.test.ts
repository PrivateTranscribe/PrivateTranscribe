import { describe, expect, it } from "vitest";
import {
  dragLeftZone,
  dragOverZone,
  dragStaysInZone,
  type DropZoneState,
  type UploadStatus,
} from "../../../src/utils/dropZoneDrag";

const at = (status: UploadStatus): DropZoneState => ({ status, beforeDrag: null });

describe("a drag over the Transcribe drop zone", () => {
  it("hands a finished transcript back when the file leaves without a drop", () => {
    const dragging = dragOverZone(at("success"));
    expect(dragging.status).toBe("drag-active");

    // Before the fix the page went to "idle" here, and the transcript, which
    // renders only on "success", was gone for good.
    expect(dragLeftZone(dragging)).toEqual({ status: "success", beforeDrag: null });
  });

  it("keeps the status it replaced through repeated dragover events", () => {
    const first = dragOverZone(at("error"));
    const again = dragOverZone(dragOverZone(first));
    expect(again).toEqual({ status: "drag-active", beforeDrag: "error" });
    expect(dragLeftZone(again).status).toBe("error");
  });

  it("goes back to the empty zone when nothing was showing", () => {
    expect(dragLeftZone(dragOverZone(at("idle"))).status).toBe("idle");
    expect(dragLeftZone(dragOverZone(at("cancelled"))).status).toBe("cancelled");
  });

  it("leaves a running transcription alone", () => {
    const running = at("processing");
    expect(dragOverZone(running)).toBe(running);
    expect(dragLeftZone(running)).toBe(running);
  });

  it("ignores a leave when no drag is going on", () => {
    const done = at("success");
    expect(dragLeftZone(done)).toBe(done);
  });

  it("treats a move onto the zone's own heading as still inside", () => {
    const heading = {};
    const zone = { contains: (other: unknown) => other === heading };
    expect(dragStaysInZone(zone, heading)).toBe(true);
    expect(dragStaysInZone(zone, {})).toBe(false);
    expect(dragStaysInZone(zone, null)).toBe(false);
    expect(dragStaysInZone(null, heading)).toBe(false);
  });
});
