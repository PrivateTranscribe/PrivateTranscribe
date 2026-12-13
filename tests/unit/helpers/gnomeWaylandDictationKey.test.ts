import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  GnomeWaylandDictationKey,
  toPortalTrigger,
  shortcutIdFor,
} = require("../../../src/helpers/gnomeWaylandDictationKey");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { REGISTRATION } = require("../../../src/helpers/linuxGlobalShortcutsPortal");

const silent = { log() {}, warn() {} };

function fakeTap(steps: string[]) {
  return {
    isRegistered: false,
    async registerKeybinding(shortcut: string) {
      steps.push(`tap:register ${shortcut}`);
      this.isRegistered = true;
      return true;
    },
    async updateKeybinding(shortcut: string) {
      steps.push(`tap:update ${shortcut}`);
      return true;
    },
    async unregisterKeybinding() {
      steps.push("tap:unregister");
      this.isRegistered = false;
      return true;
    },
    initDBusService: async () => true,
    close() {},
  };
}

function fakePortal(
  steps: string[],
  { available = true, appIdRegistration = "registered", outcome = REGISTRATION.BOUND } = {}
) {
  return {
    appIdRegistration,
    callback: null as null | ((e: unknown, phase: string) => void),
    async init() {
      return available;
    },
    async registerKeybinding(
      trigger: string,
      callback: (e: unknown, phase: string) => void,
      { shortcutId }: { shortcutId: string }
    ) {
      steps.push(`portal:bind ${trigger} as ${shortcutId}`);
      this.callback = callback;
      return outcome;
    },
    async unregisterKeybinding() {
      steps.push("portal:unregister");
    },
    async close() {},
  };
}

function keyWith(portalOptions = {}, phases: string[] = []) {
  const steps: string[] = [];
  const tap = fakeTap(steps);
  let onLost: (reason: string) => void = () => {};
  const portal = fakePortal(steps, portalOptions);
  const key = new GnomeWaylandDictationKey({
    tap,
    logger: silent,
    onKey: (phase: string) => phases.push(phase),
    createPortal: (lost: (reason: string) => void) => {
      onLost = lost;
      return portal;
    },
  });
  return { key, steps, tap, portal, lose: (reason: string) => onLost(reason) };
}

describe("GnomeWaylandDictationKey", () => {
  it("writes GNOME shortcuts in the portal's trigger form", () => {
    expect(toPortalTrigger("<Control>space")).toBe("CTRL+space");
    expect(toPortalTrigger("<Control><Shift><Super>F11")).toBe("CTRL+SHIFT+LOGO+F11");
    expect(toPortalTrigger("<Alt>r")).toBe("ALT+r");
    expect(toPortalTrigger("pause")).toBe("pause");
  });

  it("names the portal shortcut after its key, so a new key gets asked about", () => {
    expect(shortcutIdFor("<Control>space")).toBe("dictation-control-space");
    expect(shortcutIdFor("<Control><Alt>d")).toBe("dictation-control-alt-d");
    expect(shortcutIdFor("<Control>space")).not.toBe(shortcutIdFor("<Control><Alt>d"));
  });

  it("binds tap mode as a custom shortcut and leaves the portal alone", async () => {
    const { key, steps } = keyWith();
    expect(await key.registerKeybinding("<Control>space")).toBe(true);
    expect(steps).toEqual(["tap:register <Control>space"]);
    expect(key.getHoldState()).toEqual({ available: false, active: false });
  });

  it("removes the custom shortcut before the portal binds, since GNOME gives it the key", async () => {
    const phases: string[] = [];
    const { key, steps, portal } = keyWith({}, phases);
    await key.registerKeybinding("<Control>space");
    key.setWantsHold(true);

    expect(await key.updateKeybinding("<Control>space")).toBe(true);
    expect(steps).toEqual([
      "tap:register <Control>space",
      "tap:unregister",
      "portal:bind CTRL+space as dictation-control-space",
    ]);
    expect(key.getHoldState()).toEqual({ available: true, active: true });

    portal.callback!(undefined, "down");
    portal.callback!(undefined, "up");
    expect(phases).toEqual(["down", "up"]);
  });

  it("stays on tap where GNOME doesn't know the app, without touching the portal", async () => {
    const { key, steps } = keyWith({ appIdRegistration: "failed" });
    key.setWantsHold(true);
    expect(await key.registerKeybinding("<Control>space")).toBe(true);
    expect(steps).toEqual(["tap:register <Control>space"]);
    expect(key.getHoldState()).toEqual({ available: false, active: false });
  });

  it("stays on tap where GNOME has no shortcuts portal", async () => {
    const { key, steps } = keyWith({ available: false });
    key.setWantsHold(true);
    await key.registerKeybinding("<Control>space");
    expect(steps).toEqual(["tap:register <Control>space"]);
  });

  it("goes back to tap when the user declines GNOME's dialog", async () => {
    const { key, steps } = keyWith({ outcome: REGISTRATION.FAILED });
    key.setWantsHold(true);
    expect(await key.registerKeybinding("<Control>space")).toBe(true);
    expect(steps).toEqual([
      "tap:unregister",
      "portal:bind CTRL+space as dictation-control-space",
      "tap:register <Control>space",
    ]);
    expect(key.getHoldState()).toEqual({ available: true, active: false });
  });

  it("adds no tap shortcut when a newer bind took over", async () => {
    const { key, steps } = keyWith({ outcome: REGISTRATION.SUPERSEDED });
    key.setWantsHold(true);
    await key.registerKeybinding("<Control>space");
    expect(steps).not.toContain("tap:register <Control>space");
  });

  it("releases the portal when the user goes back to tap", async () => {
    const { key, steps } = keyWith();
    key.setWantsHold(true);
    await key.registerKeybinding("<Control>space");
    key.setWantsHold(false);
    steps.length = 0;

    await key.updateKeybinding("<Control>space");
    expect(steps).toEqual(["portal:unregister", "tap:register <Control>space"]);
    expect(key.getHoldState().active).toBe(false);
  });

  it("puts the tap shortcut back when GNOME drops the hold shortcut", async () => {
    const { key, steps, lose } = keyWith();
    key.setWantsHold(true);
    await key.registerKeybinding("<Control>space");
    steps.length = 0;

    lose("the portal closed the session");
    await Promise.resolve();
    expect(key.getHoldState().active).toBe(false);
    expect(steps).toEqual(["tap:register <Control>space"]);
  });

  it("unbinds both ways when the key is turned off", async () => {
    const { key, steps } = keyWith();
    key.setWantsHold(true);
    await key.registerKeybinding("<Control>space");
    steps.length = 0;

    await key.unregisterKeybinding();
    expect(steps).toEqual(["portal:unregister", "tap:unregister"]);
  });
});
