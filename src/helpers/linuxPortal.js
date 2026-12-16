// Shared plumbing for the XDG desktop portals on Linux (#195, #196): the
// a{sv} helpers, a D-Bus call with a deadline, and a portal Request answered
// through its Response signal. Adapted from OpenWhispr's
// gnomeGlobalShortcutsPortal.js at commit 670edcd (MIT, Copyright (c) 2024
// OpenWhispr Team; notice in THIRD_PARTY_NOTICES.md).
const crypto = require("crypto");

const PORTAL_SERVICE = "org.freedesktop.portal.Desktop";
const PORTAL_PATH = "/org/freedesktop/portal/desktop";
const REQUEST_INTERFACE = "org.freedesktop.portal.Request";
const SESSION_INTERFACE = "org.freedesktop.portal.Session";
const REGISTRY_INTERFACE = "org.freedesktop.host.portal.Registry";
// Portal 1.21 asks an app outside a sandbox to say who it is. GNOME matches
// this against an installed privatetranscribe.desktop (package.json desktopName).
const APP_ID = "privatetranscribe";
// The Request.Response code for a dialog the user dismissed or denied.
const USER_CANCELLED_RESPONSE = 1;

function vardict(entries = []) {
  return entries.map(([key, signature, value]) => [key, [signature, value]]);
}

function readVariant(value) {
  return Array.isArray(value?.[1]) ? value[1][0] : undefined;
}

function readDict(value) {
  return new Map((value || []).map(([key, variant]) => [key, readVariant(variant)]));
}

function newToken() {
  return `privatetranscribe_${crypto.randomUUID().replace(/-/g, "_")}`;
}

function requestPath(bus, token) {
  const sender = bus.name.slice(1).replace(/\./g, "_");
  return `${PORTAL_PATH}/request/${sender}/${token}`;
}

/** Runs `invoke(callback)` and rejects if the callback never comes. */
function callWithTimeout(member, timeoutMs, invoke) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      if (err) reject(err);
      else resolve(result);
    };
    const timeoutId = setTimeout(
      () => finish(new Error(`D-Bus call "${member}" timed out`)),
      timeoutMs
    );
    timeoutId.unref?.();
    try {
      invoke(finish);
    } catch (err) {
      finish(err);
    }
  });
}

/**
 * Calls a portal method that answers later through Request.Response, and
 * resolves with its results. A refusal rejects with `err.portalResponse` set.
 */
async function portalRequest(
  bus,
  { iface, member, signature, body, token, timeoutMs, callTimeoutMs }
) {
  const path = requestPath(bus, token);
  const signal = bus.mangle(path, REQUEST_INTERFACE, "Response");
  const match = `type='signal',sender='${PORTAL_SERVICE}',path='${path}',interface='${REQUEST_INTERFACE}',member='Response'`;
  await callWithTimeout("AddMatch", callTimeoutMs, (callback) => bus.addMatch(match, callback));

  return new Promise((resolve, reject) => {
    let settled = false;
    let timeoutId;
    const cleanup = () => {
      clearTimeout(timeoutId);
      bus.signals.removeListener(signal, onResponse);
      try {
        bus.removeMatch(match, () => undefined);
      } catch {}
    };
    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(result);
    };
    const onResponse = ([response, results]) => {
      if (response === 0) {
        finish(null, results);
        return;
      }
      const err = new Error(`Portal request was rejected (${response})`);
      err.portalResponse = response;
      finish(err);
    };
    bus.signals.once(signal, onResponse);
    // null: the request waits on the user, for as long as they take.
    if (timeoutMs != null) {
      timeoutId = setTimeout(() => {
        const err = new Error(`Portal request "${member}" timed out`);
        err.timedOut = true;
        finish(err);
      }, timeoutMs);
      timeoutId.unref?.();
    }
    bus.invoke(
      { destination: PORTAL_SERVICE, path: PORTAL_PATH, interface: iface, member, signature, body },
      (err) => {
        if (err) finish(err);
      }
    );
  });
}

// What registerAppId found, so a caller or probe can log it.
const APP_ID_REGISTRATION = Object.freeze({
  REGISTERED: "registered",
  NOT_NEEDED: "not-needed",
  FAILED: "failed",
});

// D-Bus errors that mean the portal predates the Registry interface.
const NO_REGISTRY_ERRORS = new Set([
  "org.freedesktop.DBus.Error.UnknownInterface",
  "org.freedesktop.DBus.Error.UnknownMethod",
]);

/**
 * Tells the portal our app id. Flatpak already names the app, so it skips.
 * Portals before 1.21 (Ubuntu 24.04 has 1.18) have no Registry and need no id.
 * Any other failure is logged as a warning and returned, never thrown: the
 * portal call that follows says whether the missing id mattered.
 */
async function registerAppId(bus, callTimeoutMs, logger) {
  if (process.env.FLATPAK_ID) return APP_ID_REGISTRATION.NOT_NEEDED;
  try {
    await callWithTimeout("Register", callTimeoutMs, (callback) =>
      bus.invoke(
        {
          destination: PORTAL_SERVICE,
          path: PORTAL_PATH,
          interface: REGISTRY_INTERFACE,
          member: "Register",
          signature: "sa{sv}",
          body: [APP_ID, vardict()],
        },
        callback
      )
    );
    return APP_ID_REGISTRATION.REGISTERED;
  } catch (err) {
    if (NO_REGISTRY_ERRORS.has(err?.name)) return APP_ID_REGISTRATION.NOT_NEEDED;
    logger?.warn?.("[Portal] Registering the app id failed:", err?.name, err?.message);
    return APP_ID_REGISTRATION.FAILED;
  }
}

module.exports = {
  APP_ID,
  APP_ID_REGISTRATION,
  PORTAL_PATH,
  PORTAL_SERVICE,
  SESSION_INTERFACE,
  USER_CANCELLED_RESPONSE,
  callWithTimeout,
  newToken,
  portalRequest,
  readDict,
  readVariant,
  registerAppId,
  requestPath,
  vardict,
};
