import fs from "node:fs";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The physical core count decides how many threads local Whisper gets. On
 * Linux it is read from /proc/cpuinfo; these tests hand the probe a cpuinfo
 * text (never the machine's own) and a logical core count, and check the count
 * it settles on, the estimate it uses until then, and that a failed probe
 * never stops anything.
 */

const cpuThreads = require("../../../src/helpers/cpuThreads");

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;

/** cpuinfo for `sockets` x `cores` with two hardware threads per core. */
function cpuinfo(sockets: number, cores: number) {
  const blocks: string[] = [];
  for (let s = 0; s < sockets; s += 1) {
    for (let c = 0; c < cores; c += 1) {
      for (let t = 0; t < 2; t += 1) {
        blocks.push(`processor\t: ${blocks.length}\nphysical id\t: ${s}\ncore id\t\t: ${c}\n`);
      }
    }
  }
  return blocks.join("\n");
}

function logicalCores(count: number) {
  vi.spyOn(os, "cpus").mockReturnValue(new Array(count).fill({}) as os.CpuInfo[]);
}

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  cpuThreads.resetCpuTopologyCache();
});

afterEach(() => {
  Object.defineProperty(process, "platform", originalPlatform);
  cpuThreads.resetCpuTopologyCache();
});

describe("CPU topology probe", () => {
  it("counts distinct cores across sockets, not hardware threads", async () => {
    logicalCores(16);
    const read = vi.spyOn(fs.promises, "readFile").mockResolvedValue(cpuinfo(2, 3) as never);

    // 6 cores, where the estimate from 16 logical would have said 8.
    await expect(cpuThreads.warmCpuTopology()).resolves.toBe(6);
    expect(read).toHaveBeenCalledWith("/proc/cpuinfo", "utf8");
    expect(cpuThreads.getPhysicalCoreCount()).toBe(6);

    // Cached: a second warm-up does not probe again.
    await expect(cpuThreads.warmCpuTopology()).resolves.toBe(6);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("shares one probe between callers that ask at the same time", async () => {
    logicalCores(8);
    const read = vi.spyOn(fs.promises, "readFile").mockResolvedValue(cpuinfo(1, 5) as never);

    const [a, b] = await Promise.all([cpuThreads.warmCpuTopology(), cpuThreads.warmCpuTopology()]);
    expect([a, b]).toEqual([5, 5]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("answers with the estimate until the probe has finished", async () => {
    logicalCores(16);
    let finish: (text: string) => void = () => {};
    vi.spyOn(fs.promises, "readFile").mockImplementation(
      () => new Promise((resolve) => (finish = resolve as any)) as never
    );

    // Halved for SMT on a machine big enough to have it.
    expect(cpuThreads.getPhysicalCoreCount()).toBe(8);
    finish(cpuinfo(1, 6));
    await cpuThreads.warmCpuTopology();
    expect(cpuThreads.getPhysicalCoreCount()).toBe(6);
  });

  it("falls back to the estimate when cpuinfo cannot be read or names no cores", async () => {
    logicalCores(4);
    vi.spyOn(fs.promises, "readFile").mockRejectedValueOnce(new Error("EACCES") as never);
    // A small machine is taken at face value rather than halved.
    await expect(cpuThreads.warmCpuTopology()).resolves.toBe(4);

    cpuThreads.resetCpuTopologyCache();
    logicalCores(12);
    vi.spyOn(fs.promises, "readFile").mockResolvedValue("processor\t: 0\nflags\t: sse\n" as never);
    await expect(cpuThreads.warmCpuTopology()).resolves.toBe(6);
  });

  it("feeds the probed count into the auto thread setting", async () => {
    logicalCores(32);
    vi.spyOn(fs.promises, "readFile").mockResolvedValue(cpuinfo(1, 12) as never);
    await cpuThreads.warmCpuTopology();

    // 12 physical cores, one held back (the estimate would have given 15).
    expect(cpuThreads.resolveWhisperThreads(0)).toBe(11);
    expect(cpuThreads.resolveWhisperThreads("8")).toBe(8);
  });

  it("assumes one logical core when the OS will not say", () => {
    vi.spyOn(os, "cpus").mockImplementation(() => {
      throw new Error("unavailable");
    });
    expect(cpuThreads.logicalCoreCount()).toBe(1);
    expect(cpuThreads.estimatePhysicalCores()).toBe(1);
  });
});
