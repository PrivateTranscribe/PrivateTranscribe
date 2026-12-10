import type { ElectronApplication, Page } from "@playwright/test";
import type { HardwareGpuCategory } from "../../../src/types/electron";

export type FakeGpu = {
  gpuCategory: HardwareGpuCategory;
  /** What the detector names the card; null when it found none. */
  gpuName: string | null;
};

export const RTX_DESKTOP: FakeGpu = {
  gpuCategory: "nvidia_cuda",
  gpuName: "NVIDIA GeForce RTX 3090",
};

export const AMD_LAPTOP: FakeGpu = {
  gpuCategory: "non_nvidia_gpu",
  gpuName: "AMD Radeon(TM) Graphics",
};

export const NO_GRAPHICS_CARD: FakeGpu = { gpuCategory: "cpu_only", gpuName: null };

/** An NVIDIA card the detector saw, but nvidia-smi did not answer. */
export const NVIDIA_DRIVER_SILENT: FakeGpu = {
  gpuCategory: "nvidia_no_cuda",
  gpuName: "NVIDIA GeForce RTX 3060 Laptop GPU",
};

function vendorOf(gpu: FakeGpu) {
  if (gpu.gpuCategory === "nvidia_cuda" || gpu.gpuCategory === "nvidia_no_cuda") return "nvidia";
  return gpu.gpuName ? "amd" : null;
}

/**
 * Replaces detect-hardware with this PC's real answer, edited to show `gpu`.
 * Call it before the page that reads the hardware mounts. With `hold`, every
 * answer waits for releaseHardware(), like a cold check that wakes a sleeping
 * graphics card.
 */
export async function fakeGpu(
  app: ElectronApplication,
  page: Page,
  gpu: FakeGpu,
  { hold = false }: { hold?: boolean } = {}
) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const real: any = await page.evaluate(() => (window as any).electronAPI.detectHardware());
  const d = real.detection;
  const fake = {
    ...real,
    success: true,
    detection: {
      ...d,
      gpu: {
        ...d.gpu,
        available: gpu.gpuName !== null,
        vendor: vendorOf(gpu),
        model: gpu.gpuName,
        cuda: { ...(d.gpu?.cuda || {}), available: gpu.gpuCategory === "nvidia_cuda" },
      },
      recommendations: { ...(d.recommendations || {}), gpuCategory: gpu.gpuCategory },
    },
  };
  await app.evaluate(
    ({ ipcMain }, { result, hold }) => {
      const g = globalThis as any;
      g.__ptHardwareGate = hold
        ? new Promise((resolve) => {
            g.__ptReleaseHardware = resolve;
          })
        : null;
      ipcMain.removeHandler("detect-hardware");
      ipcMain.handle("detect-hardware", async () => {
        if (g.__ptHardwareGate) await g.__ptHardwareGate;
        return result;
      });
    },
    { result: fake, hold }
  );
}

/** Lets a held detect-hardware answer through. */
export async function releaseHardware(app: ElectronApplication) {
  await app.evaluate(() => (globalThis as any).__ptReleaseHardware?.());
}
