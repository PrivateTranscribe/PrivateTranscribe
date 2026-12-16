import type { ElectronApplication, Page } from "@playwright/test";

/**
 * Made-up hardware for setup specs. Setup picks its speech engine from the PC
 * it runs on, so a spec about one engine has to own the PC too.
 */
export type FakePc = {
  gpuCategory: "non_nvidia_gpu" | "nvidia_cuda" | "cpu_only";
  parakeetHardware: { eligible: boolean; reasons: string[] };
  physicalCores: number;
  /** The detector's Whisper pick; an NVIDIA card's video memory decides it. */
  whisperModel?: string;
  vramMb?: number;
};

// Under 6 GB of video memory the detector picks Small, which Parakeet beats.
export const SMALL_NVIDIA: FakePc = {
  gpuCategory: "nvidia_cuda",
  parakeetHardware: { eligible: true, reasons: [] },
  physicalCores: 6,
  whisperModel: "small",
  vramMb: 4096,
};

export const LARGE_NVIDIA: FakePc = { ...SMALL_NVIDIA, whisperModel: "turbo", vramMb: 8192 };

/** Replace the detect-hardware handler with the real result, edited to look like `pc`. */
export async function fakeHardware(electronApp: ElectronApplication, page: Page, pc: FakePc) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const real: any = await page.evaluate(() => (window as any).electronAPI.detectHardware());
  const d = real.detection;
  const amd = pc.gpuCategory === "non_nvidia_gpu";
  const nvidia = pc.gpuCategory === "nvidia_cuda";
  const fake = {
    ...real,
    success: true,
    detection: {
      ...d,
      gpu: {
        ...d.gpu,
        available: amd || nvidia,
        vendor: nvidia ? "nvidia" : amd ? "amd" : "unknown",
        model: nvidia ? "NVIDIA GeForce GTX 1650" : amd ? "AMD Radeon Graphics" : "",
        vram: pc.vramMb ?? 0,
        cuda: { ...(d.gpu?.cuda || {}), available: nvidia },
      },
      cpu: {
        ...d.cpu,
        count: pc.physicalCores * 2,
        physicalCores: pc.physicalCores,
        avx2: true,
        model: amd || nvidia ? "AMD Ryzen 5 5500U with Radeon Graphics" : "Intel Celeron N4020",
      },
      memory: { totalBytes: 16 * 1024 ** 3 },
      recommendations: {
        transcriptionProvider: "local",
        localTranscriptionProvider: "whisper",
        whisperModel: pc.whisperModel ?? "base",
        gpuCategory: pc.gpuCategory,
        reasoning: [
          nvidia
            ? "NVIDIA GPU detected - Whisper will run on the GPU"
            : amd
              ? "AMD GPU detected - Whisper will run on CPU (GPU acceleration currently requires NVIDIA CUDA)"
              : "No dedicated GPU detected - Whisper will run on CPU",
          "Whisper Base keeps transcription quick without a GPU.",
        ],
        recoverySteps: [],
        parakeetHardware: pc.parakeetHardware,
      },
    },
  };
  await electronApp.evaluate(({ ipcMain }, result) => {
    ipcMain.removeHandler("detect-hardware");
    ipcMain.handle("detect-hardware", async () => result);
  }, fake);
}
