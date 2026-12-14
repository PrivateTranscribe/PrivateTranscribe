import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const RemoteDesktopPaste = require("../../../src/helpers/linuxRemoteDesktopPaste");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { requestPath } = require("../../../src/helpers/linuxPortal");
const { OUTCOME, KEYSYM } = RemoteDesktopPaste;

type Message = { member: string; path?: string; body?: any[] };
const SESSION = "/org/freedesktop/portal/desktop/session/7";

// A session bus whose portal answers each request through its Response signal.
function createBus(responses: Record<string, [number, unknown[]]>) {
  const calls: Message[] = [];
  const connection = Object.assign(new EventEmitter(), { ended: false, end() {} });
  connection.end = () => {
    connection.ended = true;
  };
  const bus = {
    calls,
    connection,
    name: ":1.42",
    signals: new EventEmitter(),
    invokeDbus: (_m: Message, callback: (err: null, id: string) => void) => callback(null, "id"),
    mangle: (path: string, iface: string, member: string) => `${path}|${iface}|${member}`,
    addMatch: (_m: string, callback: (err: null) => void) => callback(null),
    removeMatch: (_m: string, callback?: (err: null) => void) => callback?.(null),
    invoke(message: Message, callback: (err: Error | null) => void) {
      calls.push(message);
      callback(null);
      const response = responses[message.member];
      if (!response) return;
      const options = message.member === "CreateSession" ? message.body![0] : message.body!.at(-1);
      const token = options.find(([key]: [string]) => key === "handle_token")[1][1];
      const signal = bus.mangle(
        requestPath(bus, token),
        "org.freedesktop.portal.Request",
        "Response"
      );
      setImmediate(() => bus.signals.emit(signal, response));
    },
  };
  return bus;
}

const granted = (token = "token-2"): Record<string, [number, unknown[]]> => ({
  CreateSession: [0, [["session_handle", ["o", [SESSION]]]]],
  SelectDevices: [0, []],
  Start: [
    0,
    [
      ["devices", ["u", [1]]],
      ["restore_token", ["s", [token]]],
    ],
  ],
});

function memoryStore(initial: string | null) {
  const store = {
    token: initial,
    read: () => store.token,
    write: (token: string | null) => {
      store.token = token;
    },
  };
  return store;
}

// A paste needs a token GNOME accepts; requestPermission() gets the first one.
function pasterOn(bus: ReturnType<typeof createBus>, store = memoryStore("token-1")) {
  return new RemoteDesktopPaste({
    tokenStore: store,
    loadDbus: () => ({ sessionBus: () => bus }),
    keyGapMs: 0,
    restoreTimeoutMs: 50,
  });
}

const keyEvents = (bus: ReturnType<typeof createBus>) =>
  bus.calls
    .filter(({ member }) => member === "NotifyKeyboardKeysym")
    .map(({ body }) => [body![2], body![3]]);

describe("pasting through the RemoteDesktop portal", () => {
  it("presses Ctrl+V and lets go in reverse order", async () => {
    const bus = createBus(granted());
    expect(await pasterOn(bus).paste()).toBe(OUTCOME.PASTED);
    expect(keyEvents(bus)).toEqual([
      [KEYSYM.Control_L, 1],
      [KEYSYM.v, 1],
      [KEYSYM.v, 0],
      [KEYSYM.Control_L, 0],
    ]);
  });

  it("presses Ctrl+Shift+V for a terminal", async () => {
    const bus = createBus(granted());
    await pasterOn(bus).paste("ctrl+shift+v");
    expect(keyEvents(bus).map(([key]) => key)).toEqual([
      KEYSYM.Control_L,
      KEYSYM.Shift_L,
      KEYSYM.v,
      KEYSYM.v,
      KEYSYM.Shift_L,
      KEYSYM.Control_L,
    ]);
  });

  it("asks for a keyboard that stays allowed when the user asks, and keeps the token", async () => {
    const bus = createBus(granted("token-2"));
    const store = memoryStore(null);
    expect(await pasterOn(bus, store).requestPermission()).toBe(OUTCOME.ALLOWED);
    expect(keyEvents(bus)).toEqual([]);
    const select = bus.calls.find(({ member }) => member === "SelectDevices")!;
    const options = Object.fromEntries(select.body![1].map(([k, v]: [string, any]) => [k, v[1]]));
    expect(options.types).toBe(1);
    expect(options.persist_mode).toBe(2);
    expect(options.restore_token).toBeUndefined();
    expect(store.token).toBe("token-2");
  });

  it("restores with the saved token, which GNOME answers without a dialog", async () => {
    const bus = createBus(granted("token-3"));
    const store = memoryStore("token-2");
    await pasterOn(bus, store).paste();
    const select = bus.calls.find(({ member }) => member === "SelectDevices")!;
    const token = select.body![1].find(([k]: [string]) => k === "restore_token");
    expect(token[1][1]).toBe("token-2");
    expect(store.token).toBe("token-3");
  });

  it("closes the session after the paste, so GNOME's indicator goes away", async () => {
    const bus = createBus(granted());
    await pasterOn(bus).paste();
    const last = bus.calls.at(-1)!;
    expect(last.member).toBe("Close");
    expect(last.path).toBe(SESSION);
    expect(bus.connection.ended).toBe(true);
  });

  it("keeps the permission when a paste's request fails: a paste asks nobody", async () => {
    // The spec's 2 is "ended some other way": from a paste, a portal error.
    for (const response of [1, 2]) {
      const bus = createBus({ ...granted(), Start: [response, []] });
      const store = memoryStore("token-1");
      expect(await pasterOn(bus, store).paste()).toBe(OUTCOME.FAILED);
      expect(store.token).toBe("token-1");
      expect(keyEvents(bus)).toEqual([]);
    }
  });

  it("forgets the token when the user cancels GNOME's window", async () => {
    const bus = createBus({ ...granted(), Start: [1, []] });
    const store = memoryStore("old-token");
    expect(await pasterOn(bus, store).requestPermission()).toBe(OUTCOME.DECLINED);
    expect(store.token).toBeNull();
  });

  it("reads GNOME's Cancel, which answers 2, as a no", async () => {
    const bus = createBus({ ...granted(), Start: [2, []] });
    const store = memoryStore(null);
    expect(await pasterOn(bus, store).requestPermission()).toBe(OUTCOME.DECLINED);
    expect(store.token).toBeNull();
  });

  it("never opens GNOME's window from a paste: no token means no portal call", async () => {
    const bus = createBus(granted());
    expect(await pasterOn(bus, memoryStore(null)).paste()).toBe(OUTCOME.NEEDS_PERMISSION);
    expect(bus.calls).toEqual([]);
  });

  it("drops a token GNOME no longer accepts, and closes the window it opened", async () => {
    // GNOME answers a rejected token with its window, so Start never answers.
    const { Start: _start, ...noStart } = granted();
    const bus = createBus(noStart);
    const store = memoryStore("revoked");
    expect(await pasterOn(bus, store).paste()).toBe(OUTCOME.NEEDS_PERMISSION);
    expect(store.token).toBeNull();
    expect(keyEvents(bus)).toEqual([]);
    expect(bus.calls.at(-1)!.member).toBe("Close");
  });

  it("keeps the permission through a D-Bus error that isn't GNOME's window", async () => {
    const bus = createBus(granted());
    const invoke = bus.invoke;
    bus.invoke = (message, callback) => {
      if (message.member === "Start") return callback(new Error("Connection reset"));
      return invoke.call(bus, message, callback);
    };
    const store = memoryStore("token-1");
    expect(await pasterOn(bus, store).paste()).toBe(OUTCOME.FAILED);
    expect(store.token).toBe("token-1");
  });

  it("runs one session at a time, since each token restores once", async () => {
    const bus = createBus(granted("token-2"));
    const store = memoryStore("token-1");
    const paster = pasterOn(bus, store);
    let open = 0;
    let most = 0;
    const invoke = bus.invoke;
    bus.invoke = (message, callback) => {
      if (message.member === "CreateSession") most = Math.max(most, ++open);
      if (message.member === "Close") open--;
      return invoke.call(bus, message, callback);
    };
    await Promise.all([paster.paste(), paster.paste(), paster.paste()]);
    expect(most).toBe(1);
  });

  it("presses Shift+Insert, which pastes in GTK apps, browsers and terminals", async () => {
    const bus = createBus(granted());
    await pasterOn(bus).paste("shift+insert");
    expect(keyEvents(bus)).toEqual([
      [KEYSYM.Shift_L, 1],
      [KEYSYM.Insert, 1],
      [KEYSYM.Insert, 0],
      [KEYSYM.Shift_L, 0],
    ]);
  });

  it("fails without pressing keys when the portal grants no keyboard", async () => {
    const bus = createBus({
      ...granted(),
      Start: [0, [["devices", ["u", [2]]]]],
    });
    expect(await pasterOn(bus).paste()).toBe(OUTCOME.FAILED);
    expect(keyEvents(bus)).toEqual([]);
  });

  it("never keeps a grant without a keyboard, so Settings can't show it as allowed", async () => {
    const bus = createBus({
      ...granted(),
      Start: [
        0,
        [
          ["devices", ["u", [2]]],
          ["restore_token", ["s", ["pointer-only"]]],
        ],
      ],
    });
    const store = memoryStore(null);
    expect(await pasterOn(bus, store).requestPermission()).toBe(OUTCOME.FAILED);
    expect(store.token).toBeNull();
  });

  it("keeps the token when the whole portal is slow, not just Start", async () => {
    // A slow SelectDevices says the portal is busy; GNOME's window hangs only Start.
    const { Start: _start, ...noStart } = granted();
    const bus = createBus(noStart);
    const invoke = bus.invoke;
    bus.invoke = (message, callback) => {
      if (message.member === "SelectDevices")
        return void setTimeout(() => invoke.call(bus, message, callback), 30);
      return invoke.call(bus, message, callback);
    };
    const store = memoryStore("token-1");
    const paster = new RemoteDesktopPaste({
      tokenStore: store,
      loadDbus: () => ({ sessionBus: () => bus }),
      keyGapMs: 0,
      restoreTimeoutMs: 50,
      responsiveMs: 20,
      deadlineMs: 5000,
    });
    expect(await paster.paste()).toBe(OUTCOME.FAILED);
    expect(store.token).toBe("token-1");
  });

  it("presses nothing once the deadline passes, and still keeps GNOME's new token", async () => {
    const bus = createBus(granted("token-2"));
    const invoke = bus.invoke;
    bus.invoke = (message, callback) => {
      if (message.member === "Start")
        return void setTimeout(() => invoke.call(bus, message, callback), 60);
      return invoke.call(bus, message, callback);
    };
    const store = memoryStore("token-1");
    const paster = new RemoteDesktopPaste({
      tokenStore: store,
      loadDbus: () => ({ sessionBus: () => bus }),
      keyGapMs: 0,
      restoreTimeoutMs: 500,
      deadlineMs: 20,
    });
    expect(await paster.paste("shift+insert")).toBe(OUTCOME.LATE);
    // The session runs on to keep the token: the one it sent is spent.
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(keyEvents(bus)).toEqual([]);
    expect(store.token).toBe("token-2");
    expect(bus.calls.at(-1)!.member).toBe("Close");
  });

  it("counts time spent queued behind another session toward the deadline", async () => {
    const bus = createBus(granted("token-2"));
    const store = memoryStore("token-1");
    const paster = new RemoteDesktopPaste({
      tokenStore: store,
      loadDbus: () => ({ sessionBus: () => bus }),
      keyGapMs: 0,
      deadlineMs: 30,
      askTimeoutMs: 1000,
    });
    // GNOME's window waits on the user for a while.
    const invoke = bus.invoke;
    let starts = 0;
    bus.invoke = (message, callback) => {
      if (message.member === "Start" && ++starts === 1)
        return void setTimeout(() => invoke.call(bus, message, callback), 80);
      return invoke.call(bus, message, callback);
    };
    const asking = paster.requestPermission();
    expect(await paster.paste()).toBe(OUTCOME.LATE);
    await asking;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(keyEvents(bus)).toEqual([]);
  });

  it("reports a token GNOME rejects as needing permission, inside the deadline", async () => {
    const responses = granted();
    delete responses.Start; // GNOME's window opens and nobody answers.
    const bus = createBus(responses);
    const store = memoryStore("token-1");
    const paster = new RemoteDesktopPaste({
      tokenStore: store,
      loadDbus: () => ({ sessionBus: () => bus }),
      keyGapMs: 0,
    });
    const started = Date.now();
    expect(await paster.paste("shift+insert")).toBe(OUTCOME.NEEDS_PERMISSION);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(store.token).toBe(null);
    expect(keyEvents(bus)).toEqual([]);
  });

  it("drops the token when a person cancels GNOME's window during a paste", async () => {
    const bus = createBus({ ...granted(), Start: [2, []] });
    const invoke = bus.invoke;
    bus.invoke = (message, callback) => {
      if (message.member === "Start")
        return void setTimeout(() => invoke.call(bus, message, callback), 40);
      return invoke.call(bus, message, callback);
    };
    const store = memoryStore("token-1");
    const paster = new RemoteDesktopPaste({
      tokenStore: store,
      loadDbus: () => ({ sessionBus: () => bus }),
      keyGapMs: 0,
      restoreTimeoutMs: 500,
      responsiveMs: 20,
    });
    expect(await paster.paste()).toBe(OUTCOME.DECLINED);
    expect(store.token).toBe(null);
  });

  it("keeps the token when the portal fails a paste at once", async () => {
    const bus = createBus({ ...granted(), Start: [2, []] });
    const store = memoryStore("token-1");
    const paster = new RemoteDesktopPaste({
      tokenStore: store,
      loadDbus: () => ({ sessionBus: () => bus }),
      keyGapMs: 0,
      restoreTimeoutMs: 500,
      responsiveMs: 200,
    });
    expect(await paster.paste()).toBe(OUTCOME.FAILED);
    expect(store.token).toBe("token-1");
  });

  it("never puts a key down after the deadline, and lets go of the ones that are", async () => {
    const bus = createBus(granted());
    const invoke = bus.invoke;
    bus.invoke = (message, callback) => {
      // Shift going down is slow; the deadline passes meanwhile.
      if (
        message.member === "NotifyKeyboardKeysym" &&
        message.body![2] === KEYSYM.Shift_L &&
        message.body![3] === 1
      )
        return void setTimeout(() => invoke.call(bus, message, callback), 60);
      return invoke.call(bus, message, callback);
    };
    const paster = new RemoteDesktopPaste({
      tokenStore: memoryStore("token-1"),
      loadDbus: () => ({ sessionBus: () => bus }),
      keyGapMs: 0,
      restoreTimeoutMs: 500,
      deadlineMs: 30,
    });
    expect(await paster.paste("shift+insert")).toBe(OUTCOME.LATE);
    expect(keyEvents(bus)).toEqual([
      [KEYSYM.Shift_L, 1],
      [KEYSYM.Shift_L, 0],
    ]);
  });

  it("lets go of every key that went down when a press fails", async () => {
    const bus = createBus(granted());
    const invoke = bus.invoke;
    bus.invoke = (message, callback) => {
      if (
        message.member === "NotifyKeyboardKeysym" &&
        message.body![2] === KEYSYM.Insert &&
        message.body![3] === 1
      ) {
        bus.calls.push(message);
        return callback(new Error("No reply"));
      }
      return invoke.call(bus, message, callback);
    };
    expect(await pasterOn(bus).paste("shift+insert")).toBe(OUTCOME.FAILED);
    expect(keyEvents(bus)).toEqual([
      [KEYSYM.Shift_L, 1],
      [KEYSYM.Insert, 1],
      [KEYSYM.Insert, 0],
      [KEYSYM.Shift_L, 0],
    ]);
  });

  it("pastes where the portal is older than 1.21 and has no Registry", async () => {
    const bus = createBus(granted());
    const invoke = bus.invoke;
    bus.invoke = (message, callback) => {
      if (message.member === "Register")
        return callback({
          name: "org.freedesktop.DBus.Error.UnknownInterface",
          message: "No such interface",
        });
      return invoke.call(bus, message, callback);
    };
    expect(await pasterOn(bus).paste()).toBe(OUTCOME.PASTED);
  });

  it("reports the portal unavailable when there is no session bus", async () => {
    const paster = new RemoteDesktopPaste({
      tokenStore: memoryStore("token-1"),
      loadDbus: () => ({
        sessionBus: () => {
          throw new Error("DBUS_SESSION_BUS_ADDRESS not set");
        },
      }),
    });
    expect(await paster.paste()).toBe(OUTCOME.UNAVAILABLE);
  });
});
