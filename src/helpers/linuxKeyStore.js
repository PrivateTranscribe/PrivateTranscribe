// Stops GNOME asking for a keyring password at every start (#251).
//
// With no keyring, Chromium asks GNOME to create one each time it needs a key.
// Pressing Cancel makes it encrypt with its fixed fallback key, so keys.enc
// starts "v10", and the next start asks again to read that same file.
//
// Chromium's --password-store=basic uses the fallback key without asking. It
// reads "v10" but not "v11", a keyring's own tag, so it is set only for a file
// the fallback key wrote, and only while GNOME has no keyring open. Once there
// is one, the app starts as usual and Chromium offers to encrypt with it.
//
// Chromium reads the switch before `ready`, so this runs at the top of main.js
// and asks D-Bus synchronously. Neither question opens a window.

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const SWITCH = "password-store";
/** What Chromium writes in front of a file its fixed fallback key encrypted. */
const FALLBACK_TAG = "v10";
/** Both questions together. They took 5 ms each on Ubuntu 26.04. */
const KEYRING_LIMIT_MS = 400;

const SERVICE = "org.freedesktop.secrets";
const COLLECTION = "org.freedesktop.Secret.Collection";

/** Whether the desktop is GNOME, on Wayland or Xorg. */
function isGnomeSession(env) {
  return [env.XDG_CURRENT_DESKTOP, env.XDG_SESSION_DESKTOP, env.DESKTOP_SESSION]
    .filter(Boolean)
    .join(":")
    .toLowerCase()
    .includes("gnome");
}

/** The key store's first bytes, or null when it is missing or can't be read. */
function readStoreTag(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const head = Buffer.alloc(FALLBACK_TAG.length);
    const length = fs.readSync(fd, head, 0, head.length, 0);
    return head.toString("latin1", 0, length);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Asks whether the default keyring is there and unlocked: "unlocked",
 * "locked", "none", or "no-answer" on an error or past the limit.
 */
function readKeyringState({ run = spawnSync, now = Date.now, limitMs = KEYRING_LIMIT_MS } = {}) {
  const deadline = now() + limitMs;
  const ask = (objectPath, ...call) => {
    const left = deadline - now();
    if (left <= 0) return null;
    const result = run(
      "dbus-send",
      [
        "--session",
        "--print-reply",
        `--reply-timeout=${left}`,
        `--dest=${SERVICE}`,
        objectPath,
        ...call,
      ],
      { encoding: "utf8", timeout: left, killSignal: "SIGKILL" }
    );
    if (!result || result.error || result.status !== 0) return null;
    return String(result.stdout || "");
  };
  try {
    const alias = ask(
      "/org/freedesktop/secrets",
      "org.freedesktop.Secret.Service.ReadAlias",
      "string:default"
    );
    const collection = alias?.match(/object path "([^"]+)"/)?.[1];
    if (!collection) return "no-answer";
    if (collection === "/") return "none";
    const locked = ask(
      collection,
      "org.freedesktop.DBus.Properties.Get",
      `string:${COLLECTION}`,
      "string:Locked"
    )?.match(/boolean (true|false)/)?.[1];
    if (!locked) return "no-answer";
    return locked === "true" ? "locked" : "unlocked";
  } catch {
    return "no-answer";
  }
}

/**
 * Whether to use Chromium's fallback key without asking GNOME. `keyring` is a
 * function, so nothing is asked unless the answer can matter.
 */
function shouldUseFallbackKey({ platform, env, switchGiven, storeTag, keyring }) {
  if (platform !== "linux" || !isGnomeSession(env)) return false;
  // A --password-store the user passed wins.
  if (switchGiven) return false;
  if (storeTag() !== FALLBACK_TAG) return false;
  return keyring() !== "unlocked";
}

/**
 * Call before `ready`. Sets the switch when it is needed, and returns what was
 * found, for the log: null when there was nothing to ask.
 */
function chooseLinuxKeyStore(
  app,
  { platform = process.platform, env = process.env, readKeyring = readKeyringState } = {}
) {
  let keyringState = null;
  const useFallbackKey = shouldUseFallbackKey({
    platform,
    env,
    switchGiven: app.commandLine.hasSwitch(SWITCH),
    storeTag: () => readStoreTag(path.join(app.getPath("userData"), "keys.enc")),
    keyring: () => (keyringState = readKeyring()),
  });
  if (useFallbackKey) app.commandLine.appendSwitch(SWITCH, "basic");
  return keyringState && { keyring: keyringState, asksGnome: !useFallbackKey };
}

module.exports = { chooseLinuxKeyStore, shouldUseFallbackKey, readKeyringState };
