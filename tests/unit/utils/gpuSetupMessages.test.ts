import { describe, it, expect } from "vitest";
import {
  describeDownloadError,
  describeEngineFallback,
  describeGpuCheckFailure,
} from "../../../src/utils/gpuSetupMessages";

describe("describeDownloadError", () => {
  it("names an offline PC instead of showing the errno", () => {
    expect(describeDownloadError("getaddrinfo ENOTFOUND updates.privatetranscribe.com")).toMatch(
      /online/
    );
  });

  it("says a cancel was the user's own", () => {
    expect(describeDownloadError("Download cancelled")).toBe("You cancelled the download.");
  });

  it("says a full disk, with the engine's size only for the engine", () => {
    expect(describeDownloadError("ENOSPC: no space left on device")).toContain("1 GB");
    expect(describeDownloadError("ENOSPC: no space left on device", "model")).not.toContain("1 GB");
  });

  it("says a package that failed its signature check was not installed", () => {
    const text = describeDownloadError(
      "The GPU engine package failed its signature check: ggml-cuda.dll has no valid signature (NotSigned)"
    );
    expect(text).toMatch(/signature/);
    expect(text).toMatch(/not installed/);
  });

  it("keeps an unknown reason readable", () => {
    expect(describeDownloadError("HTTP 503")).toBe("The download failed: HTTP 503");
    expect(describeDownloadError("")).toMatch(/stopped/);
  });
});

describe("describeGpuCheckFailure", () => {
  it("names Windows' block", () => {
    const text = describeGpuCheckFailure(
      { success: true },
      { effectiveEngine: "cpu", fallback: { diagnostic: { kind: "blocked_by_os" } } }
    );
    expect(text).toMatch(/Smart App Control/);
  });

  it("asks for a fresh download when the engine fails its signature check", () => {
    const text = describeGpuCheckFailure(
      { success: true },
      {
        effectiveEngine: "cpu",
        fallback: {
          diagnostic: { kind: "unsigned_engine", message: "ggml.dll has no valid signature" },
        },
      }
    );
    expect(text).toMatch(/signature/);
    expect(text).toMatch(/[Dd]ownload the engine again/);
    expect(text).not.toMatch(/driver/);
  });

  it("says Windows could not run the signature check", () => {
    const text = describeGpuCheckFailure(
      { success: true },
      { effectiveEngine: "cpu", fallback: { diagnostic: { kind: "engine_check_failed" } } }
    );
    expect(text).toMatch(/could not finish checking/);
    expect(text).toMatch(/[Tt]ry again later/);
  });

  it("says the check cannot run on a PC that blocks PowerShell", () => {
    const text = describeGpuCheckFailure(
      { success: true },
      { effectiveEngine: "cpu", fallback: { diagnostic: { kind: "engine_check_blocked" } } }
    );
    expect(text).toMatch(/does not let PrivateTranscribe run Windows PowerShell/);
    expect(text).not.toMatch(/again/);
  });

  it("points at the driver for a startup failure", () => {
    const text = describeGpuCheckFailure(
      { success: true },
      {
        effectiveEngine: "cpu",
        fallback: { diagnostic: { kind: "startup_failure", message: "exit code 3221225781" } },
      }
    );
    expect(text).toMatch(/driver/);
    expect(text).toContain("3221225781");
  });

  it("explains a server that started on the processor without a diagnostic", () => {
    expect(describeGpuCheckFailure({ success: true }, { effectiveEngine: "cpu" })).toMatch(
      /processor instead of the graphics card/
    );
  });

  it("reports a start that failed outright", () => {
    expect(
      describeGpuCheckFailure({ success: false, reason: "Model large not downloaded" }, null)
    ).toContain("not downloaded");
  });
});

describe("describeEngineFallback", () => {
  it("never promises a retry for an engine that failed its signature check", () => {
    const { title, description } = describeEngineFallback("unsigned_engine");
    expect(title).toMatch(/GPU engine/);
    expect(description).toMatch(/signature/);
    expect(description).toMatch(/Settings/);
    expect(description).not.toMatch(/retried automatically/);
  });

  it("says a check Windows could not run is tried again", () => {
    expect(describeEngineFallback("engine_check_failed").description).toMatch(/again/);
  });

  it("does not promise a retry when the PC blocks the check", () => {
    const { title, description } = describeEngineFallback("engine_check_blocked");
    expect(title).toBe("GPU check cannot run on this PC");
    expect(description).toMatch(/administrator/);
    expect(description).not.toMatch(/again|retried/);
  });

  it("keeps the Windows block and driver wording", () => {
    expect(describeEngineFallback("blocked_by_os").title).toBe("Windows blocked the GPU engine");
    expect(describeEngineFallback("startup_failure").description).toMatch(/retried automatically/);
    expect(describeEngineFallback(undefined).title).toBe("Transcribing on CPU");
  });
});
