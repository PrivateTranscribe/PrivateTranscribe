import { describe, expect, it, vi } from "vitest";
import { removeDownloadedModels } from "../../../src/utils/removeDownloadedModels";

const ok = async () => ({ success: true });

describe("removeDownloadedModels (#249)", () => {
  it("deletes the Whisper and the Parakeet models", async () => {
    const api = {
      deleteAllWhisperModels: vi.fn(ok),
      deleteAllParakeetModels: vi.fn(ok),
    };
    await expect(removeDownloadedModels(api)).resolves.toEqual({ success: true });
    expect(api.deleteAllWhisperModels).toHaveBeenCalledOnce();
    expect(api.deleteAllParakeetModels).toHaveBeenCalledOnce();
  });

  it("still deletes Parakeet when Whisper fails, and says what went wrong", async () => {
    const api = {
      deleteAllWhisperModels: vi.fn(async () => {
        throw new Error("file in use");
      }),
      deleteAllParakeetModels: vi.fn(ok),
    };
    await expect(removeDownloadedModels(api)).resolves.toEqual({
      success: false,
      error: "file in use",
    });
    expect(api.deleteAllParakeetModels).toHaveBeenCalledOnce();
  });

  it("reports a Parakeet model that could not be deleted", async () => {
    const api = {
      deleteAllWhisperModels: vi.fn(ok),
      deleteAllParakeetModels: vi.fn(async () => ({ success: false, error: "no access" })),
    };
    await expect(removeDownloadedModels(api)).resolves.toEqual({
      success: false,
      error: "no access",
    });
  });
});
