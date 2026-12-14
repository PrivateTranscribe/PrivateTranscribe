import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const GnomeWaylandPaste = require("../../../src/helpers/gnomeWaylandPaste");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { OUTCOME } = require("../../../src/helpers/linuxRemoteDesktopPaste");

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup(
  outcome: string = OUTCOME.PASTED,
  savedState: object | null = null,
  isXWayland = true
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-gnome-paste-"));
  dirs.push(dir);
  const stateFile = path.join(dir, GnomeWaylandPaste.STATE_FILE);
  if (savedState) fs.writeFileSync(stateFile, JSON.stringify(savedState));
  const selections = { clipboard: "dictated", primary: "user's selection" };
  const clipboard = {
    readText: async () => selections.clipboard,
    selection: {
      readText: async () => selections.primary,
      writeText: async (text: string) => {
        selections.primary = text;
      },
    },
  };
  const chords: string[] = [];
  const restored: unknown[] = [];
  let tokenStore: { read(): string | null; write(t: string | null): void } | null = null;
  const paster = {
    paste: async (chord: string) => {
      chords.push(chord);
      return outcome;
    },
    requestPermission: async () => {
      if (outcome === OUTCOME.ALLOWED) tokenStore!.write("token-1");
      return outcome;
    },
  };
  const paste = new GnomeWaylandPaste({
    stateFile,
    clipboard,
    restoreDelayMs: 200,
    isXWayland: () => isXWayland,
    restoreClipboard: async (snapshot: unknown) => {
      restored.push(snapshot);
      selections.clipboard = "before";
    },
    createPaster: (store: typeof tokenStore) => {
      tokenStore = store;
      return paster;
    },
  });
  return { paste, selections, chords, restored, stateFile };
}

describe("pasting on GNOME Wayland", () => {
  it("knows GNOME Wayland from the session, whichever backend the app runs on", () => {
    const gnome = { XDG_SESSION_TYPE: "wayland", XDG_CURRENT_DESKTOP: "ubuntu:GNOME" };
    expect(GnomeWaylandPaste.isGnomeWaylandSession(gnome)).toBe(true);
    expect(GnomeWaylandPaste.isGnomeWaylandSession({ ...gnome, XDG_SESSION_TYPE: "x11" })).toBe(
      false
    );
    expect(GnomeWaylandPaste.isGnomeWaylandSession({ ...gnome, XDG_CURRENT_DESKTOP: "KDE" })).toBe(
      false
    );
  });

  it("puts the text in both selections and presses Shift+Insert", async () => {
    const { paste, selections, chords } = setup();
    const result = await paste.paste("dictated", { text: "before" });
    expect(chords).toEqual(["shift+insert"]);
    expect(selections.primary).toBe("dictated");
    expect(result).toMatchObject({ delivered: true, dispatched: true });
  });

  it("gives both selections back only after the target has had time to read them", async () => {
    vi.useFakeTimers();
    const { paste, selections, restored } = setup();
    const primaryBefore = await paste.readPrimary();
    await paste.paste("dictated", { text: "before" }, primaryBefore);
    await vi.advanceTimersByTimeAsync(150);
    expect(selections).toEqual({ clipboard: "dictated", primary: "dictated" });
    await vi.advanceTimersByTimeAsync(100);
    expect(restored).toEqual([{ text: "before" }]);
    expect(selections).toEqual({ clipboard: "before", primary: "user's selection" });
  });

  it("keeps what the user copied or selected while the target was reading", async () => {
    vi.useFakeTimers();
    const { paste, selections, restored } = setup();
    await paste.paste("dictated", { text: "before" }, await paste.readPrimary());
    selections.clipboard = "copied after";
    selections.primary = "selected after";
    await vi.advanceTimersByTimeAsync(250);
    expect(restored).toEqual([]);
    expect(selections).toEqual({ clipboard: "copied after", primary: "selected after" });
  });

  it("gives back what the user had before two dictations in a row", async () => {
    vi.useFakeTimers();
    const { paste, selections, restored } = setup();
    await paste.paste("one", { text: "before" }, await paste.readPrimary());
    await vi.advanceTimersByTimeAsync(150);
    // The second dictation's snapshot holds the first one's text.
    selections.clipboard = "two";
    await paste.paste("two", { text: "one" }, await paste.readPrimary());
    // The first restore would fire now, before the second target reads.
    await vi.advanceTimersByTimeAsync(100);
    expect(selections).toEqual({ clipboard: "two", primary: "two" });
    await vi.advanceTimersByTimeAsync(150);
    expect(restored).toEqual([{ text: "before" }]);
    expect(selections).toEqual({ clipboard: "before", primary: "user's selection" });
  });

  it("leaves the text in place and says why when the user hasn't allowed pasting", async () => {
    vi.useFakeTimers();
    const { paste, selections, restored } = setup(OUTCOME.NEEDS_PERMISSION);
    const result = await paste.paste("dictated", { text: "before" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(result).toMatchObject({
      delivered: false,
      dispatched: false,
      clipboardPreserved: true,
      fallbackReason: "gnome-permission",
    });
    expect(restored).toEqual([]);
    expect(selections).toEqual({ clipboard: "dictated", primary: "dictated" });
  });

  it("presses nothing from a native Wayland window, whose clipboard never leaves the app", async () => {
    // Shift+Insert would paste whatever the target held before.
    const { paste, chords } = setup(OUTCOME.PASTED, null, false);
    const result = await paste.paste("dictated", { text: "before" });
    expect(chords).toEqual([]);
    expect(result).toMatchObject({
      delivered: false,
      dispatched: false,
      clipboardPreserved: false,
      clipboardUnreachable: true,
      fallbackReason: "native-wayland",
    });
  });

  it("is allowed once GNOME's window is answered with Share, and remembers it", async () => {
    const { paste, stateFile } = setup(OUTCOME.ALLOWED);
    expect(paste.getState()).toEqual({ allowed: false, declined: false });
    expect(await paste.requestPermission()).toMatchObject({
      allowed: true,
      declined: false,
      outcome: OUTCOME.ALLOWED,
    });
    expect(JSON.parse(fs.readFileSync(stateFile, "utf8")).restoreToken).toBe("token-1");
  });

  it("remembers a cancelled window, so setup and Settings offer to ask again", async () => {
    const { paste } = setup(OUTCOME.DECLINED);
    expect(await paste.requestPermission()).toMatchObject({ allowed: false, declined: true });
    expect(paste.getState().declined).toBe(true);
  });

  it("reads a saved permission from an earlier run", () => {
    const { paste } = setup(OUTCOME.PASTED, { restoreToken: "token-9" });
    expect(paste.getState()).toEqual({ allowed: true, declined: false });
  });
});
