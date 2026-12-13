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

function fakeDeclined(ids: string[] = []) {
  const set = new Set(ids);
  return {
    set,
    has: (id: string) => set.has(id),
    add: (id: string) => void set.add(id),
    delete: (id: string) => void set.delete(id),
  };
}

function keyWith(
  portalOptions = {},
  phases: string[] = [],
  declined = fakeDeclined(),
  approved: string[] = []
) {
  const steps: string[] = [];
  const tap = fakeTap(steps);
  let onLost: (reason: string) => void = () => {};
  const portal = fakePortal(steps, portalOptions);
  const key = new GnomeWaylandDictationKey({
    tap,
    declined,
    logger: silent,
    isApproved: async (id: string) => approved.includes(id),
    releaseWaitMs: 0,
    onKey: (phase: string) => phases.push(phase),
    createPortal: (lost: (reason: string) => void) => {
      onLost = lost;
      return portal;
    },
  });
  return { key, steps, tap, portal, declined, lose: (reason: string) => onLost(reason) };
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
    expect(key.getHoldState()).toMatchObject({ available: false, active: false });
  });

  it("keeps the key on tap while GNOME asks, then binds again without the custom shortcut", async () => {
    const phases: string[] = [];
    const { key, steps, portal } = keyWith({}, phases);
    await key.registerKeybinding("<Control>space");
    key.setWantsHold(true);

    expect(await key.updateKeybinding("<Control>space")).toBe(true);
    // GNOME gives the key to the custom shortcut if it is there when the
    // portal binds, so the approved id is bound a second time without it.
    expect(steps).toEqual([
      "tap:register <Control>space",
      "tap:update <Control>space",
      "portal:bind CTRL+space as dictation-control-space",
      "tap:unregister",
      "portal:bind CTRL+space as dictation-control-space",
    ]);
    expect(key.getHoldState()).toEqual({
      probed: true,
      available: true,
      active: true,
      declined: false,
      deferred: false,
    });

    portal.callback!(undefined, "down");
    portal.callback!(undefined, "up");
    expect(phases).toEqual(["down", "up"]);
  });

  it("stays on tap where GNOME doesn't know the app, without touching the portal", async () => {
    const { key, steps } = keyWith({ appIdRegistration: "failed" });
    key.setWantsHold(true);
    expect(await key.registerKeybinding("<Control>space")).toBe(true);
    expect(steps).toEqual(["tap:register <Control>space"]);
    expect(key.getHoldState()).toMatchObject({ available: false, active: false });
  });

  it("ends the check when the portal throws, with hold off", async () => {
    const { key, portal } = keyWith();
    portal.init = async () => {
      throw new Error("bus gone");
    };
    await expect(key.probeHold()).rejects.toThrow("bus gone");
    expect(key.getHoldState()).toMatchObject({ probed: true, available: false });
  });

  it("says hold is unknown until the portal check ends", async () => {
    const { key } = keyWith({ available: false });
    expect(key.getHoldState()).toMatchObject({ probed: false, available: false });
    await key.probeHold();
    expect(key.getHoldState()).toMatchObject({ probed: true, available: false });
  });

  it("stays on tap where GNOME has no shortcuts portal", async () => {
    const { key, steps } = keyWith({ available: false });
    key.setWantsHold(true);
    await key.registerKeybinding("<Control>space");
    expect(steps).toEqual(["tap:register <Control>space"]);
  });

  it("goes back to tap when GNOME's dialog fails", async () => {
    const { key, steps } = keyWith({ outcome: REGISTRATION.FAILED });
    key.setWantsHold(true);
    expect(await key.registerKeybinding("<Control>space")).toBe(true);
    expect(steps).toEqual([
      "tap:register <Control>space",
      "portal:bind CTRL+space as dictation-control-space",
      "tap:update <Control>space",
    ]);
    expect(key.getHoldState()).toMatchObject({ available: true, active: false, declined: false });
  });

  it("remembers a declined key, so the next launch binds tap without asking", async () => {
    const first = keyWith({ outcome: REGISTRATION.DECLINED });
    first.key.setWantsHold(true);
    await first.key.registerKeybinding("<Control>space");
    expect(first.declined.set.has("dictation-control-space")).toBe(true);
    expect(first.key.getHoldState()).toMatchObject({ active: false, declined: true });

    const next = keyWith({}, [], first.declined);
    next.key.setWantsHold(true);
    await next.key.probeHold();
    expect(await next.key.registerKeybinding("<Control>space")).toBe(true);
    expect(next.steps).toEqual(["portal:unregister", "tap:register <Control>space"]);
    expect(next.key.getHoldState()).toEqual({
      probed: true,
      available: true,
      active: false,
      declined: true,
      deferred: false,
    });
  });

  it("asks GNOME again when the user asks, and forgets the decline once allowed", async () => {
    const { key, steps, declined } = keyWith({}, [], fakeDeclined(["dictation-control-space"]));
    key.setWantsHold(true);
    await key.registerKeybinding("<Control>space");
    steps.length = 0;

    await key.askAgain();
    expect(steps).toEqual([
      "tap:update <Control>space",
      "portal:bind CTRL+space as dictation-control-space",
      "tap:unregister",
      "portal:bind CTRL+space as dictation-control-space",
    ]);
    expect(declined.set.size).toBe(0);
    expect(key.getHoldState()).toMatchObject({ active: true, declined: false });
  });

  it("asks about a changed key even after the old key was declined", async () => {
    const { key, steps } = keyWith({}, [], fakeDeclined(["dictation-control-space"]));
    key.setWantsHold(true);
    await key.registerKeybinding("<Control><Alt>j");
    expect(steps).toContain("portal:bind CTRL+ALT+j as dictation-control-alt-j");
  });

  it("asks GNOME once when the same key is bound twice while its window is open", async () => {
    const { key, steps } = keyWith();
    key.setWantsHold(true);
    await Promise.all([key.registerKeybinding("<Control>space"), key.askAgain()]);
    // One request that shows the window, and the second bind once it's allowed.
    expect(steps).toEqual([
      "tap:register <Control>space",
      "portal:bind CTRL+space as dictation-control-space",
      "tap:unregister",
      "portal:bind CTRL+space as dictation-control-space",
    ]);
  });

  it("holds GNOME's dialog back until setup has explained it", async () => {
    const { key, steps } = keyWith();
    key.setWantsHold(true);
    key.setHoldDeferred(true);
    await key.probeHold();
    await key.registerKeybinding("<Control>space");
    expect(steps).toEqual(["portal:unregister", "tap:register <Control>space"]);
    expect(key.getHoldState()).toMatchObject({ active: false, deferred: true });

    await key.askAgain();
    expect(steps.slice(2)).toEqual([
      "tap:update <Control>space",
      "portal:bind CTRL+space as dictation-control-space",
      "tap:unregister",
      "portal:bind CTRL+space as dictation-control-space",
    ]);
    expect(key.getHoldState()).toMatchObject({ active: true, deferred: false });
  });

  it("binds an id GNOME already allowed once, without the custom shortcut", async () => {
    const { key, steps } = keyWith({}, [], fakeDeclined(), ["dictation-control-space"]);
    await key.registerKeybinding("<Control>space");
    key.setWantsHold(true);
    expect(await key.updateKeybinding("<Control>space")).toBe(true);
    expect(steps).toEqual([
      "tap:register <Control>space",
      "tap:unregister",
      "portal:bind CTRL+space as dictation-control-space",
    ]);
    expect(key.getHoldState()).toMatchObject({ active: true });
  });

  it("drops the second bind when the key changed while GNOME let go of the old one", async () => {
    const { key, steps } = keyWith();
    key.setWantsHold(true);
    const tap = (key as unknown as { tap: { unregisterKeybinding: () => Promise<boolean> } }).tap;
    const unregister = tap.unregisterKeybinding.bind(tap);
    tap.unregisterKeybinding = async () => {
      (key as unknown as { shortcut: string }).shortcut = "<Control><Alt>j";
      return unregister();
    };
    await key.registerKeybinding("<Control>space");
    expect(
      steps.filter((step) => step === "portal:bind CTRL+space as dictation-control-space")
    ).toHaveLength(1);
  });

  it("leaves the custom shortcut to a newer bind that took over", async () => {
    const { key, steps } = keyWith({ outcome: REGISTRATION.SUPERSEDED });
    key.setWantsHold(true);
    await key.registerKeybinding("<Control>space");
    expect(steps).toEqual([
      "tap:register <Control>space",
      "portal:bind CTRL+space as dictation-control-space",
    ]);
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
