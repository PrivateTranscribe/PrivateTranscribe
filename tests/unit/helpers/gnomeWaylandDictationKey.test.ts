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

/**
 * A portal whose first bind waits on GNOME's window until the test answers
 * it. Like the real one, a bind that an unregister overtook while the window
 * was open reports SUPERSEDED, except a decline, which is the user's answer.
 */
function windowPortal(steps: string[], approved: string[]) {
  let answer!: (choice: "add" | "cancel") => void;
  const answered = new Promise<"add" | "cancel">((resolve) => (answer = resolve));
  let generation = 0;
  let windows = 0;
  const portal = {
    appIdRegistration: "registered",
    callback: null as null | ((e: unknown, phase: string) => void),
    init: async () => true,
    async registerKeybinding(
      trigger: string,
      callback: (e: unknown, phase: string) => void,
      { shortcutId }: { shortcutId: string }
    ) {
      generation += 1;
      const mine = generation;
      steps.push(`portal:bind ${trigger} as ${shortcutId}`);
      if (!approved.includes(shortcutId)) {
        windows += 1;
        const choice = await answered;
        if (choice === "add") approved.push(shortcutId);
        if (choice === "cancel") return REGISTRATION.DECLINED;
      }
      if (mine !== generation) return REGISTRATION.SUPERSEDED;
      portal.callback = callback;
      return REGISTRATION.BOUND;
    },
    async unregisterKeybinding() {
      generation += 1;
      steps.push("portal:unregister");
    },
    async close() {},
  };
  return { portal, answer, windows: () => windows };
}

function keyWithWindow({ releaseWaitMs = 0 } = {}) {
  const steps: string[] = [];
  const approved: string[] = [];
  const tap = fakeTap(steps);
  const { portal, answer, windows } = windowPortal(steps, approved);
  const key = new GnomeWaylandDictationKey({
    tap,
    declined: fakeDeclined(),
    logger: silent,
    isApproved: async (id: string) => approved.includes(id),
    releaseWaitMs,
    createPortal: () => portal,
  });
  return { key, steps, tap, answer, windows, approved };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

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
      failed: false,
      asking: false,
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
    expect(next.steps).toEqual(["tap:register <Control>space"]);
    expect(next.key.getHoldState()).toEqual({
      probed: true,
      available: true,
      active: false,
      declined: true,
      deferred: false,
      failed: false,
      asking: false,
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
    expect(steps).toEqual(["tap:register <Control>space"]);
    expect(key.getHoldState()).toMatchObject({ active: false, deferred: true });

    await key.askAgain();
    expect(steps.slice(1)).toEqual([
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
    const { key, steps, tap } = keyWith();
    key.setWantsHold(true);
    const unregister = tap.unregisterKeybinding.bind(tap);
    let newer: Promise<unknown> | undefined;
    tap.unregisterKeybinding = async () => {
      newer ??= key.registerKeybinding("<Control><Alt>j");
      return unregister();
    };
    await key.registerKeybinding("<Control>space");
    await newer;
    expect(
      steps.filter((step) => step === "portal:bind CTRL+space as dictation-control-space")
    ).toHaveLength(1);
    expect(key.getHoldState()).toMatchObject({ active: true });
    expect((key as unknown as { holdId: string }).holdId).toBe("dictation-control-alt-j");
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

  it("keeps the key alive when Settings rebinds it while GNOME's window is open", async () => {
    const { key, tap, answer, windows } = keyWithWindow();
    key.setWantsHold(true);
    const first = key.registerKeybinding("<Control>space");
    await settle();
    expect(tap.isRegistered).toBe(true);

    // The hotkey field takes the key away while it listens, then gives it back.
    await key.unregisterKeybinding();
    expect(tap.isRegistered).toBe(false);
    // The bind returns at once, with the key tapping, rather than waiting on GNOME.
    expect(await key.registerKeybinding("<Control>space")).toBe(true);
    expect(tap.isRegistered).toBe(true);
    expect(key.getHoldState()).toMatchObject({ active: false, asking: true });

    answer("add");
    await first;
    await settle();
    expect(key.getHoldState()).toMatchObject({ active: true, asking: false, failed: false });
    expect(tap.isRegistered).toBe(false);
    expect(windows()).toBe(1);
  });

  it("binds the hold once GNOME allows it after a Tap and back to Hold", async () => {
    const { key, tap, answer, windows } = keyWithWindow();
    key.setWantsHold(true);
    const first = key.registerKeybinding("<Control>space");
    await settle();

    key.setWantsHold(false);
    expect(await key.updateKeybinding("<Control>space")).toBe(true);
    key.setWantsHold(true);
    expect(await key.updateKeybinding("<Control>space")).toBe(true);
    expect(tap.isRegistered).toBe(true);

    answer("add");
    await first;
    await settle();
    expect(key.getHoldState()).toMatchObject({ active: true });
    expect(windows()).toBe(1);
  });

  it("keeps a Cancel in a window the app had already moved past", async () => {
    const { key, tap, answer, windows } = keyWithWindow();
    key.setWantsHold(true);
    const first = key.registerKeybinding("<Control>space");
    await settle();
    await key.unregisterKeybinding();
    await key.registerKeybinding("<Control>space");

    answer("cancel");
    await first;
    await settle();
    expect(key.getHoldState()).toMatchObject({ active: false, declined: true });
    expect(tap.isRegistered).toBe(true);
    expect(windows()).toBe(1);
  });

  it("gives GNOME time to let go of the tap shortcut before an allowed id binds", async () => {
    const steps: string[] = [];
    const tap = fakeTap(steps);
    const times: Record<string, number> = {};
    const portal = fakePortal(steps);
    const bind = portal.registerKeybinding.bind(portal);
    portal.registerKeybinding = async (...args: Parameters<typeof bind>) => {
      times.bind = Date.now();
      return bind(...args);
    };
    const unregister = tap.unregisterKeybinding.bind(tap);
    tap.unregisterKeybinding = async () => {
      times.unregister = Date.now();
      return unregister();
    };
    const key = new GnomeWaylandDictationKey({
      tap,
      declined: fakeDeclined(),
      logger: silent,
      isApproved: async () => true,
      releaseWaitMs: 60,
      createPortal: () => portal,
    });
    await key.registerKeybinding("<Control>space");
    key.setWantsHold(true);
    await key.updateKeybinding("<Control>space");
    expect(times.bind - times.unregister).toBeGreaterThanOrEqual(50);
    expect(key.getHoldState()).toMatchObject({ active: true });
  });

  it("binds no hold after the user went back to Tap during GNOME's wait", async () => {
    const { key, steps } = keyWith({}, [], fakeDeclined(), ["dictation-control-space"]);
    (key as unknown as { releaseWaitMs: number }).releaseWaitMs = 40;
    await key.registerKeybinding("<Control>space");
    key.setWantsHold(true);
    const toHold = key.updateKeybinding("<Control>space");
    await new Promise((resolve) => setTimeout(resolve, 10));
    key.setWantsHold(false);
    await Promise.all([toHold, key.updateKeybinding("<Control>space")]);

    expect(steps.filter((step) => step.startsWith("portal:bind"))).toEqual([]);
    expect(key.getHoldState()).toMatchObject({ active: false });
    expect(key.isRegistered).toBe(true);
  });

  it("binds no hold when the tap shortcut couldn't be removed", async () => {
    const { key, steps, tap } = keyWith({}, [], fakeDeclined(), ["dictation-control-space"]);
    await key.registerKeybinding("<Control>space");
    tap.unregisterKeybinding = async () => false;
    key.setWantsHold(true);
    expect(await key.updateKeybinding("<Control>space")).toBe(true);
    expect(steps.filter((step) => step.startsWith("portal:bind"))).toEqual([]);
    expect(key.getHoldState()).toMatchObject({ active: false });
  });

  it("stays on tap after GNOME drops the hold, until the user asks again", async () => {
    const { key, steps, lose } = keyWith({}, [], fakeDeclined(), ["dictation-control-space"]);
    key.setWantsHold(true);
    await key.registerKeybinding("<Control>space");
    lose("the portal stopped");
    await settle();
    expect(key.getHoldState()).toMatchObject({ active: false, failed: true });

    steps.length = 0;
    await key.updateKeybinding("<Control>space");
    expect(steps).toEqual(["tap:update <Control>space"]);

    await key.askAgain();
    expect(key.getHoldState()).toMatchObject({ active: true, failed: false });
  });

  it("opens no window for a key unbound before the window could open", async () => {
    const { key, steps, tap } = keyWithWindow();
    // gsettings takes a moment, and the field's unbind arrives during it.
    const register = tap.registerKeybinding.bind(tap);
    let unbind: Promise<unknown> | undefined;
    tap.registerKeybinding = async (shortcut: string) => {
      unbind ??= key.unregisterKeybinding();
      await new Promise((resolve) => setTimeout(resolve, 10));
      return register(shortcut);
    };
    key.setWantsHold(true);
    const bind = key.registerKeybinding("<Control>space");
    await Promise.all([bind, unbind]);
    expect(steps.filter((step) => step.startsWith("portal:bind"))).toEqual([]);
    expect(key.getHoldState()).toMatchObject({ asking: false });
  });

  it("asks through GNOME's window again after GNOME dropped a key it had allowed", async () => {
    const steps: string[] = [];
    const approved: string[] = [];
    const tap = fakeTap(steps);
    const { portal, answer, windows } = windowPortal(steps, approved);
    let lose: (reason: string) => void = () => {};
    const key = new GnomeWaylandDictationKey({
      tap,
      declined: fakeDeclined(),
      logger: silent,
      isApproved: async (id: string) => approved.includes(id),
      releaseWaitMs: 0,
      createPortal: (onLost: (reason: string) => void) => {
        lose = onLost;
        return portal;
      },
    });
    key.setWantsHold(true);
    answer("add");
    await key.registerKeybinding("<Control>space");
    expect(key.getHoldState()).toMatchObject({ active: true });

    // The user removes the shortcut in GNOME's Settings.
    approved.length = 0;
    lose("the portal closed the session");
    await settle();
    steps.length = 0;
    await key.askAgain();
    // The key taps while GNOME asks, rather than waiting on the window untapped.
    expect(steps.slice(0, 2)).toEqual([
      "tap:update <Control>space",
      "portal:bind CTRL+space as dictation-control-space",
    ]);
    expect(windows()).toBe(2);
    expect(key.getHoldState()).toMatchObject({ active: true });
  });

  it("asks again for a key GNOME dropped when another key was allowed (A, B, back to A)", async () => {
    // GNOME keeps one approved list per app: allowing B drops A.
    const steps: string[] = [];
    let approved: string[] = [];
    const answers: ((choice: "add") => void)[] = [];
    const tap = fakeTap(steps);
    const portal = {
      appIdRegistration: "registered",
      init: async () => true,
      async registerKeybinding(
        trigger: string,
        _cb: unknown,
        { shortcutId }: { shortcutId: string }
      ) {
        steps.push(`portal:bind ${trigger} as ${shortcutId}`);
        if (!approved.includes(shortcutId)) {
          await new Promise((resolve) => answers.push(resolve));
          approved = [shortcutId];
        }
        return REGISTRATION.BOUND;
      },
      async unregisterKeybinding() {
        steps.push("portal:unregister");
      },
      async close() {},
    };
    const key = new GnomeWaylandDictationKey({
      tap,
      declined: fakeDeclined(),
      logger: silent,
      isApproved: async (id: string) => approved.includes(id),
      releaseWaitMs: 0,
      createPortal: () => portal,
    });
    key.setWantsHold(true);
    for (const shortcut of ["<Control>space", "<Control><Alt>u"]) {
      const bound = key.registerKeybinding(shortcut);
      await vi.waitFor(() => expect(answers.length).toBeGreaterThan(0));
      answers.shift()!("add");
      await bound;
      await vi.waitFor(() => expect(key.getHoldState()).toMatchObject({ active: true }));
    }

    // Back to A, which GNOME no longer has: its window opens and waits.
    steps.length = 0;
    // The bind's promise waits for the window, which nobody answers here.
    void key.registerKeybinding("<Control>space");
    await vi.waitFor(() => expect(key.getHoldState()).toMatchObject({ asking: true }));
    // The key taps while the window waits.
    expect(steps).toContain("tap:register <Control>space");
    // Nothing queues behind the open window: an unbind still goes through.
    const unbind = key.unregisterKeybinding();
    const timedOut = await Promise.race([
      unbind.then(() => false),
      new Promise((resolve) => setTimeout(() => resolve(true), 200)),
    ]);
    expect(timedOut).toBe(false);
  });

  it.each(["<Control>num1", ""])(
    "keeps the hold key working when GNOME can't bind the new one (%s)",
    async (invalid) => {
      const { key, steps } = keyWith({}, [], fakeDeclined(), ["dictation-control-space"]);
      key.setWantsHold(true);
      expect(await key.registerKeybinding("<Control>space")).toBe(true);
      steps.length = 0;

      expect(await key.updateKeybinding(invalid)).toBe(false);

      expect(steps).toEqual([]);
      expect(key.getHoldState()).toMatchObject({ active: true });
      // The next mode change still binds the key that works.
      key.setWantsHold(false);
      await key.updateKeybinding("<Control>space");
      expect(steps).toEqual(["portal:unregister", "tap:register <Control>space"]);
    }
  );

  it("falls back to tap when the portal stops while an allowed key binds", async () => {
    const { key, steps, lose } = keyWith(
      { outcome: REGISTRATION.SUPERSEDED },
      [],
      fakeDeclined(),
      ["dictation-control-space"]
    );
    key.setWantsHold(true);
    const bound = key.registerKeybinding("<Control>space");
    lose("the portal stopped");

    expect(await bound).toBe(true);
    expect(key.isRegistered).toBe(true);
    expect(steps.at(-1)).toBe("tap:register <Control>space");
    expect(key.getHoldState()).toMatchObject({ active: false, failed: true });
  });

  it("takes away a dictation entry an earlier run left, before the hold binds", async () => {
    const { key, steps, tap, approved } = keyWithWindow({ releaseWaitMs: 40 });
    // A crash left the entry in GNOME's list; this run never registered it.
    (tap as any).hasKeybinding = () => true;
    key.setWantsHold(true);
    approved.push("dictation-control-space");
    const started = Date.now();
    await key.registerKeybinding("<Control>space");
    expect(steps.slice(0, 2)).toEqual([
      "tap:unregister",
      "portal:bind CTRL+space as dictation-control-space",
    ]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
  });

  it("offers Try again when the tap shortcut can't be taken away", async () => {
    const { key, tap, approved } = keyWithWindow();
    tap.unregisterKeybinding = async () => false;
    key.setWantsHold(true);
    approved.push("dictation-control-space");
    await key.registerKeybinding("<Control>space");
    expect(key.getHoldState()).toMatchObject({ active: false, failed: true });
  });
});
