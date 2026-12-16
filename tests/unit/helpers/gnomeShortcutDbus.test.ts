import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const GnomeShortcutManager = require("../../../src/helpers/gnomeShortcut");

function fakeDbus(nameReply: number) {
  const exported: Record<string, any> = {};
  const connection = Object.assign(new EventEmitter(), { end: vi.fn() });
  const bus = {
    connection,
    requestName: (_name: string, _flags: number, callback: (err: null, r: number) => void) =>
      callback(null, nameReply),
    exportInterface: (methods: Record<string, () => void>, path: string, iface: any) => {
      exported.methods = methods;
      exported.path = path;
      exported.iface = iface;
    },
  };
  return { module: { sessionBus: () => bus }, exported, connection };
}

describe("the D-Bus service a GNOME custom shortcut calls (#195)", () => {
  it("exports Toggle, which runs the dictation callback", async () => {
    const dbus = fakeDbus(1);
    const callback = vi.fn();
    const manager = new GnomeShortcutManager();
    expect(await manager.initDBusService(callback, { loadDbus: () => dbus.module })).toBe(true);
    expect(dbus.exported.path).toBe("/com/PrivateTranscribe/App");
    expect(dbus.exported.iface.name).toBe("com.PrivateTranscribe.App");
    dbus.exported.methods.Toggle();
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("exports Press, which hands the app's other shortcuts their key id", async () => {
    const dbus = fakeDbus(1);
    const manager = new GnomeShortcutManager();
    const pressed: string[] = [];
    manager.onPress = (keyId: string) => pressed.push(keyId);
    await manager.initDBusService(vi.fn(), { loadDbus: () => dbus.module });

    expect(dbus.exported.iface.methods.Press).toEqual(["s", ""]);
    dbus.exported.methods.Press("ctrl-alt-r");
    expect(pressed).toEqual(["ctrl-alt-r"]);

    // Triggers only: no text, path or command gets through.
    dbus.exported.methods.Press("$(rm -rf ~)");
    dbus.exported.methods.Press("/home/user/file");
    dbus.exported.methods.Press("x".repeat(200));
    expect(pressed).toEqual(["ctrl-alt-r"]);
  });

  it("gives up when another program owns the name", async () => {
    const dbus = fakeDbus(3);
    const manager = new GnomeShortcutManager();
    expect(await manager.initDBusService(vi.fn(), { loadDbus: () => dbus.module })).toBe(false);
    expect(dbus.connection.end).toHaveBeenCalled();
    expect(manager.bus).toBeNull();
  });

  it("gives up quietly when the D-Bus library is missing", async () => {
    const manager = new GnomeShortcutManager();
    expect(await manager.initDBusService(vi.fn(), { loadDbus: () => null })).toBe(false);
  });

  it("loads the library it ships with", async () => {
    expect(() => require("@homebridge/dbus-native")).not.toThrow();
  });
});
