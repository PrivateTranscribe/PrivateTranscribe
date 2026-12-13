import { describe, expect, it } from "vitest";
import {
  canLeaveMicrophoneStep,
  classifyMicrophoneError,
} from "../../../src/utils/microphoneSetup";

const domError = (name: string) => Object.assign(new Error(name), { name });

describe("classifyMicrophoneError", () => {
  it("reads a PC with no input as no device", () => {
    expect(classifyMicrophoneError(domError("NotFoundError"))).toBe("no-device");
    expect(classifyMicrophoneError(domError("OverconstrainedError"))).toBe("no-device");
  });

  it("reads an operating-system refusal as blocked", () => {
    expect(classifyMicrophoneError(domError("NotAllowedError"))).toBe("blocked");
    expect(classifyMicrophoneError(domError("SecurityError"))).toBe("blocked");
  });

  it("reads anything else as failed", () => {
    expect(classifyMicrophoneError(domError("NotReadableError"))).toBe("failed");
    expect(classifyMicrophoneError(null)).toBe("failed");
  });
});

describe("canLeaveMicrophoneStep", () => {
  it("waits for Allow", () => {
    expect(canLeaveMicrophoneStep({ consentRecorded: false, status: "unknown" })).toBe(false);
    expect(canLeaveMicrophoneStep({ consentRecorded: false, status: "ready" })).toBe(false);
  });

  it("lets a PC without a working microphone finish setup once Allow is pressed", () => {
    for (const status of ["ready", "no-device", "blocked", "failed", "unknown"] as const) {
      expect(canLeaveMicrophoneStep({ consentRecorded: true, status })).toBe(true);
    }
  });
});
