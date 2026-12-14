import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Several cases are adapted from OpenWhispr's
// test/helpers/gnomeGlobalShortcutsPortal.test.js at commit 670edcd (MIT).
const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Portal = require("../../../src/helpers/linuxGlobalShortcutsPortal");
const { REGISTRATION } = Portal;

type Message = { member: string; path?: string; body?: any[]; interface?: string };

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function createBus() {
  const calls = { invoke: [] as Message[], invokeDbus: [] as Message[] };
  const connection = Object.assign(new EventEmitter(), { end: () => undefined });
  return {
    calls,
    connection,
    name: ":1.42",
    signals: new EventEmitter(),
    invoke(message: Message, callback: (err: Error | null, result?: unknown) => void) {
      calls.invoke.push(message);
      if (message.member === "Get") callback(null, ["u", [1]]);
      else callback(null);
    },
    invokeDbus(message: Message, callback: (err: Error | null, result?: unknown) => void) {
      calls.invokeDbus.push(message);
      callback(null, "bus-id");
    },
    mangle(path: string, iface: string, member: string) {
      return JSON.stringify({ path, interface: iface, member });
    },
    addMatch(_match: string, callback: (err: Error | null) => void) {
      callback(null);
    },
    removeMatch(_match: string, callback?: (err: Error | null) => void) {
      callback?.(null);
    },
  };
}

type Bus = ReturnType<typeof createBus>;

const SESSION = "/org/freedesktop/portal/desktop/session/1";
const sessionReply = (handle: string) => [["session_handle", ["o", [handle]]]];
const shortcutsReply = (id: string, trigger?: string) => [
  [
    "shortcuts",
    ["a(sa{sv})", [[[id, trigger ? [["trigger_description", ["s", [trigger]]]] : []]]]],
  ],
];
const shortcutSignal = (bus: Bus, member: string) =>
  bus.mangle("/org/freedesktop/portal/desktop", "org.freedesktop.portal.GlobalShortcuts", member);

function portalOn(bus: Bus, options: Record<string, unknown> = {}) {
  return new Portal({ loadDbus: () => ({ sessionBus: () => bus }), ...options });
}

// Answers each portal request through its Response signal, as the portal does.
function respondWith(bus: Bus, portal: any, responses: Record<string, unknown[]>) {
  const invoke = bus.invoke;
  bus.invoke = (message, callback) => {
    const response = responses[message.member];
    if (!response) return invoke.call(bus, message, callback);
    callback(null);
    const options = message.member === "CreateSession" ? message.body![0] : message.body![3];
    const token = options.find(([key]: [string]) => key === "handle_token")[1][1];
    const signal = bus.mangle(
      portal._requestPath(token),
      "org.freedesktop.portal.Request",
      "Response"
    );
    setImmediate(() => bus.signals.emit(signal, response));
  };
}

let savedFlatpakId: string | undefined;
beforeEach(() => {
  savedFlatpakId = process.env.FLATPAK_ID;
  delete process.env.FLATPAK_ID;
});
afterEach(() => {
  if (savedFlatpakId === undefined) delete process.env.FLATPAK_ID;
  else process.env.FLATPAK_ID = savedFlatpakId;
});

describe("connecting", () => {
  it("says who it is with our app id, as portal 1.21 requires", async () => {
    const bus = createBus();
    expect(await portalOn(bus).init()).toBe(true);
    const register = bus.calls.invoke.find(({ member }) => member === "Register");
    expect(register?.interface).toBe("org.freedesktop.host.portal.Registry");
    expect(register?.body?.[0]).toBe("privatetranscribe");
  });

  it("skips Register inside Flatpak, where the sandbox already names the app", async () => {
    process.env.FLATPAK_ID = "com.privatetranscribe.App";
    const bus = createBus();
    expect(await portalOn(bus).init()).toBe(true);
    expect(bus.calls.invoke.some(({ member }) => member === "Register")).toBe(false);
  });

  it("carries on where the portal is older than 1.21 and has no Registry", async () => {
    const bus = createBus();
    const invoke = bus.invoke;
    bus.invoke = (message, callback) => {
      if (message.member === "Register")
        callback({
          name: "org.freedesktop.DBus.Error.UnknownInterface",
          message: "No such interface",
        });
      else invoke.call(bus, message, callback);
    };
    const portal = portalOn(bus);
    expect(await portal.init()).toBe(true);
    expect(portal.appIdRegistration).toBe("not-needed");
  });

  it("warns, and still tries, when registering the app id fails for another reason", async () => {
    const bus = createBus();
    const invoke = bus.invoke;
    bus.invoke = (message, callback) => {
      if (message.member === "Register")
        callback({ name: "org.freedesktop.portal.Error.Failed", message: "No desktop file" });
      else invoke.call(bus, message, callback);
    };
    const portal = portalOn(bus);
    expect(await portal.init()).toBe(true);
    expect(portal.appIdRegistration).toBe("failed");
  });

  it("reports the portal missing when the D-Bus library will not load", async () => {
    const portal = new Portal({
      loadDbus: () => {
        throw new Error("Cannot find module");
      },
    });
    expect(await portal.init()).toBe(false);
  });

  it("reports the portal missing when GNOME has no GlobalShortcuts version", async () => {
    const bus = createBus();
    bus.invoke = (message, callback) => {
      if (message.member === "Get") callback(new Error("No such interface"));
      else callback(null);
    };
    expect(await portalOn(bus).init()).toBe(false);
  });

  it("shares one connection between callers that arrive together", async () => {
    let connections = 0;
    const bus = createBus();
    const connected = deferred();
    const invokeDbus = bus.invokeDbus;
    bus.invokeDbus = (message, callback) => {
      connected.promise.then(() => invokeDbus.call(bus, message, callback));
    };
    const portal = new Portal({
      loadDbus: () => ({
        sessionBus: () => {
          connections += 1;
          return bus;
        },
      }),
    });
    const both = Promise.all([portal.init(), portal.init()]);
    connected.resolve(undefined);
    expect(await both).toEqual([true, true]);
    expect(connections).toBe(1);
  });
});

describe("binding the key", () => {
  it("reports the key going down and up, for this session and shortcut only", async () => {
    const bus = createBus();
    const portal = portalOn(bus);
    respondWith(bus, portal, {
      CreateSession: [0, sessionReply(SESSION)],
      BindShortcuts: [0, shortcutsReply("dictation", "Ctrl+Space")],
    });
    const phases: string[] = [];
    expect(
      await portal.registerKeybinding("CTRL+space", (_e: unknown, phase: string) =>
        phases.push(phase)
      )
    ).toBe(REGISTRATION.BOUND);

    for (const member of ["Activated", "Deactivated"]) {
      bus.signals.emit(shortcutSignal(bus, member), [SESSION, "readaloud"]);
      bus.signals.emit(shortcutSignal(bus, member), ["/other/session", "dictation"]);
    }
    expect(phases).toEqual([]);
    bus.signals.emit(shortcutSignal(bus, "Activated"), [SESSION, "dictation"]);
    bus.signals.emit(shortcutSignal(bus, "Deactivated"), [SESSION, "dictation"]);
    expect(phases).toEqual(["down", "up"]);
  });

  it("reports a held key as one down and one up, though GNOME repeats Activated", async () => {
    const bus = createBus();
    const portal = portalOn(bus);
    respondWith(bus, portal, {
      CreateSession: [0, sessionReply(SESSION)],
      BindShortcuts: [0, shortcutsReply("dictation", "Ctrl+Space")],
    });
    const phases: string[] = [];
    await portal.registerKeybinding("CTRL+space", (_e: unknown, phase: string) =>
      phases.push(phase)
    );
    for (let tick = 0; tick < 35; tick += 1) {
      bus.signals.emit(shortcutSignal(bus, "Activated"), [SESSION, "dictation"]);
    }
    bus.signals.emit(shortcutSignal(bus, "Deactivated"), [SESSION, "dictation"]);
    bus.signals.emit(shortcutSignal(bus, "Activated"), [SESSION, "dictation"]);
    expect(phases).toEqual(["down", "up", "down"]);
  });

  it("keeps the trigger GNOME bound, which can differ from the one asked for", async () => {
    const bus = createBus();
    const portal = portalOn(bus);
    respondWith(bus, portal, {
      CreateSession: [0, sessionReply(SESSION)],
      BindShortcuts: [0, shortcutsReply("dictation", "Super+D")],
    });
    await portal.registerKeybinding("CTRL+space", () => undefined);
    expect(portal.getBoundTrigger()).toBe("Super+D");
    await portal.unregisterKeybinding();
    expect(portal.getBoundTrigger()).toBeNull();
  });

  it("calls a dismissed dialog declined, GNOME's Cancel included, and other refusals failed", async () => {
    for (const [code, expected] of [
      [1, REGISTRATION.DECLINED],
      // GNOME 50.1 answers Cancel in its dialog with 2.
      [2, REGISTRATION.DECLINED],
      [3, REGISTRATION.FAILED],
    ] as const) {
      const bus = createBus();
      const portal = portalOn(bus);
      respondWith(bus, portal, {
        CreateSession: [0, sessionReply(SESSION)],
        BindShortcuts: [code, []],
      });
      expect(await portal.registerKeybinding("CTRL+space", () => undefined)).toBe(expected);
      expect(portal.sessionHandle).toBeNull();
    }
  });

  it("closes the new session and binds nothing when unregistered during CreateSession", async () => {
    const bus = createBus();
    const portal = portalOn(bus);
    const created = deferred<unknown>();
    const requests: string[] = [];
    portal._request = (member: string) => {
      requests.push(member);
      return member === "CreateSession"
        ? created.promise
        : Promise.resolve(shortcutsReply("dictation"));
    };
    const registration = portal.registerKeybinding("CTRL+space", () => undefined);
    await new Promise(setImmediate);
    await portal.unregisterKeybinding();
    created.resolve(sessionReply(SESSION));

    expect(await registration).toBe(REGISTRATION.SUPERSEDED);
    expect(requests).toEqual(["CreateSession"]);
    expect(portal.sessionHandle).toBeNull();
    expect(
      bus.calls.invoke.some(({ member, path }) => member === "Close" && path === SESSION)
    ).toBe(true);
  });

  it("leaves the newer registration bound when a superseded one fails", async () => {
    const bus = createBus();
    const portal = portalOn(bus);
    const firstBind = deferred<unknown>();
    let sessions = 0;
    portal._request = (member: string) => {
      if (member === "CreateSession") {
        sessions += 1;
        return Promise.resolve(sessionReply(`/session/${sessions}`));
      }
      return sessions === 1 ? firstBind.promise : Promise.resolve(shortcutsReply("dictation"));
    };
    const first = portal.registerKeybinding("CTRL+space", () => undefined);
    await new Promise(setImmediate);
    expect(await portal.registerKeybinding("CTRL+space", () => undefined)).toBe(REGISTRATION.BOUND);
    firstBind.reject(new Error("Portal request was rejected (2)"));
    expect(await first).toBe(REGISTRATION.SUPERSEDED);
    expect(portal.sessionHandle).toBe("/session/2");
  });

  it("waits for GNOME's window however long it takes", async () => {
    const bus = createBus();
    const portal = portalOn(bus, { requestTimeoutMs: 5 });
    const bind = deferred<unknown>();
    const timeouts: Array<number | null | undefined> = [];
    portal._request = (member: string, _s: string, _b: unknown, _t: string, options?: any) => {
      timeouts.push(options?.timeoutMs);
      return member === "CreateSession" ? Promise.resolve(sessionReply(SESSION)) : bind.promise;
    };
    const binding = portal.registerKeybinding("CTRL+space", () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    bind.resolve(shortcutsReply("dictation"));
    expect(await binding).toBe(REGISTRATION.BOUND);
    // CreateSession keeps the default timeout; BindShortcuts has none.
    expect(timeouts).toEqual([undefined, null]);
  });

  it("closes a session only after GNOME's window on it is answered", async () => {
    const bus = createBus();
    const portal = portalOn(bus);
    const bind = deferred<unknown>();
    portal._request = (member: string) =>
      member === "CreateSession" ? Promise.resolve(sessionReply(SESSION)) : bind.promise;
    const closes = () =>
      bus.calls.invoke.filter((m) => m.member === "Close" && m.path === SESSION).length;

    const binding = portal.registerKeybinding("CTRL+space", () => undefined);
    await new Promise(setImmediate);
    await portal.unregisterKeybinding();
    expect(closes()).toBe(0);

    bind.resolve(shortcutsReply("dictation"));
    expect(await binding).toBe(REGISTRATION.SUPERSEDED);
    await new Promise(setImmediate);
    expect(closes()).toBe(1);
  });
});

describe("losing the key while it is held", () => {
  async function boundPortal() {
    const bus = createBus();
    const lost: string[] = [];
    const portal = portalOn(bus, { onLost: (reason: string) => lost.push(reason) });
    respondWith(bus, portal, {
      CreateSession: [0, sessionReply(SESSION)],
      BindShortcuts: [0, shortcutsReply("dictation")],
    });
    const phases: string[] = [];
    await portal.registerKeybinding("CTRL+space", (_e: unknown, phase: string) =>
      phases.push(phase)
    );
    bus.signals.emit(shortcutSignal(bus, "Activated"), [SESSION, "dictation"]);
    return { bus, portal, lost, phases };
  }

  it("reports a session GNOME closed, lets go of the held key, and ignores its signals after", async () => {
    const { bus, portal, lost, phases } = await boundPortal();
    bus.signals.emit(bus.mangle(SESSION, "org.freedesktop.portal.Session", "Closed"), []);
    expect(lost).toEqual(["the portal closed the session"]);
    expect(portal.sessionHandle).toBeNull();
    // GNOME sends no Deactivated for a closed session, so the recording would run on.
    expect(phases).toEqual(["down", "up"]);
    bus.signals.emit(shortcutSignal(bus, "Deactivated"), [SESSION, "dictation"]);
    bus.signals.emit(shortcutSignal(bus, "Activated"), [SESSION, "dictation"]);
    expect(phases).toEqual(["down", "up"]);
  });

  it("reports the session bus closing, and connects again after", async () => {
    const { bus, portal, lost, phases } = await boundPortal();
    bus.connection.emit("end");
    expect(lost).toEqual(["the session bus closed"]);
    expect(phases).toEqual(["down", "up"]);
    expect(portal.bus).toBeNull();
    expect(portal.isAvailable()).toBe(false);
    expect(await portal.init()).toBe(true);
  });

  it("lets go of the held key when the portal stops", async () => {
    const { bus, lost, phases } = await boundPortal();
    const owner = bus.mangle("/org/freedesktop/DBus", "org.freedesktop.DBus", "NameOwnerChanged");
    bus.signals.emit(owner, ["org.example.Other", ":1.7", ""]);
    expect(lost).toEqual([]);
    bus.signals.emit(owner, ["org.freedesktop.portal.Desktop", ":1.7", ""]);
    expect(lost).toEqual(["org.freedesktop.portal.Desktop stopped"]);
    expect(phases).toEqual(["down", "up"]);
  });

  it("discards a key held while the screen locks, and takes the next press", async () => {
    const { bus, phases } = await boundPortal();
    const lock = bus.mangle("/org/gnome/ScreenSaver", "org.gnome.ScreenSaver", "ActiveChanged");
    bus.signals.emit(lock, [true]);
    // GNOME sends no Deactivated for it, measured on Ubuntu 26.04.
    expect(phases).toEqual(["down", "locked"]);
    bus.signals.emit(lock, [false]);
    bus.signals.emit(shortcutSignal(bus, "Activated"), [SESSION, "dictation"]);
    expect(phases).toEqual(["down", "locked", "down"]);
  });

  it("ignores a lock while no key is held", async () => {
    const { bus, phases } = await boundPortal();
    bus.signals.emit(shortcutSignal(bus, "Deactivated"), [SESSION, "dictation"]);
    bus.signals.emit(
      bus.mangle("/org/gnome/ScreenSaver", "org.gnome.ScreenSaver", "ActiveChanged"),
      [true]
    );
    expect(phases).toEqual(["down", "up"]);
  });

  it("lets go of the held key when the app unbinds it", async () => {
    const { portal, phases } = await boundPortal();
    await portal.unregisterKeybinding();
    expect(phases).toEqual(["down", "up"]);
  });

  it("does not report a loss for a session it closed itself", async () => {
    const { bus, portal, lost } = await boundPortal();
    await portal.unregisterKeybinding();
    bus.signals.emit(bus.mangle(SESSION, "org.freedesktop.portal.Session", "Closed"), []);
    bus.connection.emit("end");
    expect(lost).toEqual([]);
  });
});

describe("GNOME's window", () => {
  function windowOpen() {
    const bus = createBus();
    const portal = portalOn(bus);
    const bind = deferred<unknown[]>();
    const invoke = bus.invoke;
    bus.invoke = (message, callback) => {
      if (message.member !== "CreateSession" && message.member !== "BindShortcuts") {
        return invoke.call(bus, message, callback);
      }
      callback(null);
      const options = message.member === "CreateSession" ? message.body![0] : message.body![3];
      const token = options.find(([key]: [string]) => key === "handle_token")[1][1];
      const signal = bus.mangle(
        portal._requestPath(token),
        "org.freedesktop.portal.Request",
        "Response"
      );
      if (message.member === "CreateSession") {
        setImmediate(() => bus.signals.emit(signal, [0, sessionReply(SESSION)]));
      } else {
        bind.promise.then((response) => bus.signals.emit(signal, response));
      }
    };
    const binding = portal.registerKeybinding("CTRL+space", () => undefined);
    return { bus, portal, bind, binding };
  }

  it("keeps a Cancel the app had already moved past", async () => {
    const { portal, bind, binding } = windowOpen();
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    await portal.unregisterKeybinding();
    bind.resolve([2, []]);
    expect(await binding).toBe(REGISTRATION.DECLINED);
  });

  it("gives up on a window whose portal stopped", async () => {
    const { bus, binding } = windowOpen();
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    bus.signals.emit(
      bus.mangle("/org/freedesktop/DBus", "org.freedesktop.DBus", "NameOwnerChanged"),
      ["org.freedesktop.impl.portal.desktop.gnome", ":1.9", ""]
    );
    expect(await binding).toBe(REGISTRATION.SUPERSEDED);
  });
});

describe("timeouts", () => {
  it("rejects a D-Bus call the service never answers", async () => {
    const portal = portalOn(createBus(), { callTimeoutMs: 5 });
    portal.bus = { invoke: () => undefined };
    await expect(portal._invoke({ member: "Get" })).rejects.toThrow(/D-Bus call "Get" timed out/);
  });

  it("times out a portal request and removes its response listener", async () => {
    const portal = portalOn(createBus(), { requestTimeoutMs: 5 });
    const signals = new EventEmitter();
    const removed: string[] = [];
    portal.bus = {
      name: ":1.42",
      signals,
      mangle: (path: string, iface: string, member: string) =>
        JSON.stringify({ path, iface, member }),
      addMatch: (_m: string, callback: (err: null) => void) => callback(null),
      removeMatch: (match: string, callback?: (err: null) => void) => {
        removed.push(match);
        callback?.(null);
      },
      invoke: () => undefined,
    };
    await expect(portal._request("BindShortcuts", "", [], "token")).rejects.toThrow(
      /Portal request "BindShortcuts" timed out/
    );
    expect(signals.eventNames()).toHaveLength(0);
    expect(removed).toHaveLength(1);
  });
});
