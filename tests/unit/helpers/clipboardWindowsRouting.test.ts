import { describe, expect, test, vi } from "vitest";

vi.mock("electron", () => ({
  app: {},
  clipboard: {
    readHTML: vi.fn(() => ""),
    readImage: vi.fn(() => ({ isEmpty: () => true })),
    readRTF: vi.fn(() => ""),
    readText: vi.fn(() => ""),
    write: vi.fn(),
    writeText: vi.fn(),
  },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const ClipboardManager = require("../../../src/helpers/clipboard");

const HELPER_PATH = "C:\\app\\resources\\bin\\windows-fast-paste.exe";

describe("ClipboardManager Windows paste routing", () => {
  test("the legacy nircmd and PowerShell paste paths no longer exist", () => {
    // Paste routing stopped falling back to these after a failed helper paste, because an
    // unconfirmed second attempt could report success when nothing was pasted. Keeping
    // the methods around invited a future caller to reintroduce that bug, so they are
    // gone entirely. This test fails if either one comes back.
    const manager = new ClipboardManager();
    expect(manager.pasteWithNircmd).toBeUndefined();
    expect(manager.pasteWithPowerShell).toBeUndefined();
  });

  test("uses the native fast paste helper when it is available", async () => {
    const manager = new ClipboardManager();
    vi.spyOn(manager, "getFastPastePath").mockReturnValue(HELPER_PATH);
    const fastPaste = vi.spyOn(manager, "pasteWithFastPaste").mockResolvedValue(undefined);

    await manager.pasteWindows({ text: "before" });

    expect(fastPaste).toHaveBeenCalledWith(HELPER_PATH, { text: "before" }, {});
  });

  test("passes the send-enter request through to the helper", async () => {
    const manager = new ClipboardManager();
    vi.spyOn(manager, "getFastPastePath").mockReturnValue(HELPER_PATH);
    const fastPaste = vi.spyOn(manager, "pasteWithFastPaste").mockResolvedValue(undefined);

    await manager.pasteWindows({ text: "before" }, { sendEnter: true });

    expect(fastPaste).toHaveBeenCalledWith(HELPER_PATH, { text: "before" }, { sendEnter: true });
  });

  test("only hands the helper --send-enter when asked to send", () => {
    const manager = new ClipboardManager();
    const spawned = vi
      .spyOn(manager, "_spawnFastPaste")
      .mockImplementation(() => ({ on() {}, stdout: null, stderr: null }) as never);
    vi.useFakeTimers();
    try {
      void manager.pasteWithFastPaste(HELPER_PATH, { text: "before" }, { sendEnter: true });
      void manager.pasteWithFastPaste(HELPER_PATH, { text: "before" });
      vi.advanceTimersByTime(50);
    } finally {
      vi.useRealTimers();
    }

    expect(spawned.mock.calls[0][1]).toContain("--send-enter");
    expect(spawned.mock.calls[1][1]).not.toContain("--send-enter");
  });

  // The floor is not a sleep in the app: the helper is told what is left of
  // 30 ms after the clipboard write and waits only that, after its own start.
  test.each([
    [0, "30"],
    [12, "18"],
    [30, "0"],
    [45, "0"],
  ])("passes what is left of the 30 ms floor, %i ms after the write", (since, left) => {
    const manager = new ClipboardManager();
    const spawned = vi
      .spyOn(manager, "_spawnFastPaste")
      .mockImplementation(() => ({ on() {}, stdout: null, stderr: null }) as never);
    const now = vi.spyOn(performance, "now").mockReturnValue(1000 + since);
    vi.useFakeTimers();
    try {
      void manager.pasteWithFastPaste(HELPER_PATH, {}, { text: "x", marks: { written: 1000 } });
      vi.advanceTimersByTime(1);
    } finally {
      vi.useRealTimers();
      now.mockRestore();
    }
    const args = spawned.mock.calls[0][1] as string[];
    expect(args[args.indexOf("--min-delay-ms") + 1]).toBe(left);
  });

  test("passes the whole floor when the write time is unknown", () => {
    const manager = new ClipboardManager();
    const spawned = vi
      .spyOn(manager, "_spawnFastPaste")
      .mockImplementation(() => ({ on() {}, stdout: null, stderr: null }) as never);
    vi.useFakeTimers();
    try {
      void manager.pasteWithFastPaste(HELPER_PATH, {}, { text: "x" });
      vi.advanceTimersByTime(1);
    } finally {
      vi.useRealTimers();
    }
    const args = spawned.mock.calls[0][1] as string[];
    expect(args[args.indexOf("--min-delay-ms") + 1]).toBe("30");
  });

  test("starts the helper without a fixed wait after the clipboard write", () => {
    const manager = new ClipboardManager();
    const spawned = vi
      .spyOn(manager, "_spawnFastPaste")
      .mockImplementation(() => ({ on() {}, stdout: null, stderr: null }) as never);
    vi.useFakeTimers();
    try {
      void manager.pasteWithFastPaste(HELPER_PATH, { text: "before" }, { text: "x" });
      vi.advanceTimersByTime(1);
    } finally {
      vi.useRealTimers();
    }
    expect(spawned).toHaveBeenCalledTimes(1);
  });

  test("hands the helper the text over stdin, never as an argument", () => {
    const manager = new ClipboardManager();
    const text = "Hej æøå\r\nnæste linje 🎙️";
    const written: Buffer[] = [];
    const stdin = { on: vi.fn(), end: vi.fn((chunk?: Buffer) => chunk && written.push(chunk)) };
    const spawned = vi
      .spyOn(manager, "_spawnFastPaste")
      .mockImplementation(() => ({ on() {}, stdin, stdout: null, stderr: null }) as never);
    vi.useFakeTimers();
    try {
      void manager.pasteWithFastPaste(HELPER_PATH, { text: "before" }, { text, sendEnter: true });
      vi.advanceTimersByTime(50);
    } finally {
      vi.useRealTimers();
    }

    expect(spawned.mock.calls[0][1].slice(0, 2)).toEqual(["--text-stdin", "--send-enter"]);
    expect(JSON.stringify(spawned.mock.calls)).not.toContain("æøå");
    expect(stdin.end).toHaveBeenCalledTimes(1);
    expect(Buffer.concat(written).toString("utf8")).toBe(text);
    // A helper that exits before reading closes the pipe; that must not throw.
    expect(stdin.on).toHaveBeenCalledWith("error", expect.any(Function));
  });

  test("a helper that closed its stdin early does not take the paste down", async () => {
    const { EventEmitter } = await import("node:events");
    const manager = new ClipboardManager();
    manager.pasteDiagnostics.record = vi.fn();
    const stdin = Object.assign(new EventEmitter(), {
      end: vi.fn(() => {
        stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      }),
    });
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    vi.spyOn(manager, "_spawnFastPaste").mockReturnValue(child as never);

    const pending = manager.pasteWithFastPaste(HELPER_PATH, { text: "before" }, { text: "x" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    child.stderr.emit("data", Buffer.from("no foreground window"));
    child.emit("close", 2);

    await expect(pending).rejects.toThrow("exited with code 2");
  });

  test("times each of the helper's own stages for the paste timing line", async () => {
    const { EventEmitter } = await import("node:events");
    const manager = new ClipboardManager();
    manager.pasteDiagnostics.record = vi.fn();
    const child = Object.assign(new EventEmitter(), {
      stdin: { on() {}, end() {} },
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    vi.spyOn(manager, "_spawnFastPaste").mockReturnValue(child as never);
    const marks: Record<string, number> = {};

    const pending = manager.pasteWithFastPaste(HELPER_PATH, {}, { text: "x", marks });
    await new Promise((resolve) => setTimeout(resolve, 60));
    for (const stage of ["started", "clipboard", "accessibility", "input", "dispatched"]) {
      child.stderr.emit("data", Buffer.from(`PT_PASTE_STAGE ${stage}\r\n`));
    }
    child.emit("close", 1);
    await expect(pending).rejects.toThrow();

    for (const stage of ["started", "clipboard", "accessibility", "input", "dispatched"]) {
      expect(marks[`helper:${stage}`], stage).toBeGreaterThanOrEqual(marks.helperStarted);
    }
    expect(marks.ctrlVSent).toBeGreaterThanOrEqual(marks["helper:dispatched"]);
  });

  test("pasteText gives the Windows helper the text it pastes", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const vm = await import("node:vm");
    const { createRequire } = await import("node:module");
    const filename = path.resolve("src/helpers/clipboard.js");
    const requireHelper = createRequire(filename);
    const clipboard = {
      read: async () => [],
      readText: async () => "",
      writeText: vi.fn(async () => {}),
      write: vi.fn(async () => {}),
    };
    const module = { exports: undefined as any };
    vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
      module,
      __dirname: path.dirname(filename),
      setTimeout,
      clearTimeout,
      console,
      Buffer,
      process: { platform: "win32", env: {} },
      require: (name: string) =>
        name === "electron" ? { clipboard, ClipboardItem: class {}, app: {} } : requireHelper(name),
    });
    const manager = new module.exports();
    const pasteWindows = vi
      .spyOn(manager, "pasteWindows")
      .mockResolvedValue({ delivered: true } as never);

    await manager.pasteText("dictated text");

    // The clipboard is written first, as before; the helper gets the same text.
    expect(clipboard.writeText).toHaveBeenCalledWith("dictated text");
    expect(pasteWindows.mock.calls[0][1]).toMatchObject({ text: "dictated text" });
  });

  test("reports an Enter the helper pressed on a target it could not read", async () => {
    const manager = new ClipboardManager();
    vi.spyOn(manager, "getFastPastePath").mockReturnValue(HELPER_PATH);
    const notConfirmed = Object.assign(new Error("not confirmed"), {
      code: "WINDOWS_PASTE_NOT_CONFIRMED",
      dispatched: true,
      evidence: "none",
      enterSent: true,
    });
    vi.spyOn(manager, "pasteWithFastPaste").mockRejectedValue(notConfirmed);

    await expect(manager.pasteWindows({ text: "before" }, { sendEnter: true })).resolves.toEqual({
      delivered: false,
      evidence: "none",
      dispatched: true,
      enterSent: true,
      fallback: "clipboard",
      method: "windows-fast-paste",
    });
  });

  test("keeps the transcript on the clipboard when the helper is missing", async () => {
    const manager = new ClipboardManager();
    vi.spyOn(manager, "getFastPastePath").mockReturnValue(null);

    // No helper means nothing was ever sent, so the text really is not in the
    // target field and the user is worth telling.
    await expect(manager.pasteWindows({ text: "before" })).resolves.toEqual({
      delivered: false,
      evidence: "absent",
      dispatched: false,
      enterSent: false,
      fallback: "clipboard",
      method: "windows-fast-paste",
    });
  });

  test("does not attempt an unconfirmable second paste when the helper fails", async () => {
    const manager = new ClipboardManager();
    vi.spyOn(manager, "getFastPastePath").mockReturnValue(HELPER_PATH);
    vi.spyOn(manager, "pasteWithFastPaste").mockRejectedValue(new Error("SendInput failed"));

    await expect(manager.pasteWindows({ text: "before" })).resolves.toEqual({
      delivered: false,
      evidence: "absent",
      dispatched: false,
      enterSent: false,
      fallback: "clipboard",
      method: "windows-fast-paste",
    });
  });

  test("does not replace a negative paste acknowledgement with an unconfirmed legacy success", async () => {
    const manager = new ClipboardManager();
    vi.spyOn(manager, "getFastPastePath").mockReturnValue(HELPER_PATH);
    const notConfirmed = Object.assign(new Error("not confirmed"), {
      code: "WINDOWS_PASTE_NOT_CONFIRMED",
      dispatched: true,
      evidence: "absent",
    });
    vi.spyOn(manager, "pasteWithFastPaste").mockRejectedValue(notConfirmed);

    await expect(manager.pasteWindows({ text: "before" })).resolves.toEqual({
      delivered: false,
      evidence: "absent",
      dispatched: true,
      enterSent: false,
      fallback: "clipboard",
      method: "windows-fast-paste",
    });
  });

  // A helper that could not read the target says so, and that has to reach the
  // caller intact or the app warns about a paste nobody can say failed.
  test("passes an unreadable target through instead of calling it a failure", async () => {
    const manager = new ClipboardManager();
    vi.spyOn(manager, "getFastPastePath").mockReturnValue(HELPER_PATH);
    const unreadable = Object.assign(new Error("not confirmed"), {
      code: "WINDOWS_PASTE_NOT_CONFIRMED",
      dispatched: true,
      evidence: "none",
    });
    vi.spyOn(manager, "pasteWithFastPaste").mockRejectedValue(unreadable);

    await expect(manager.pasteWindows({ text: "before" })).resolves.toEqual({
      delivered: false,
      evidence: "none",
      dispatched: true,
      enterSent: false,
      fallback: "clipboard",
      method: "windows-fast-paste",
    });
  });
});
