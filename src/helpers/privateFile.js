// Files that hold an API key or a token, readable only by their owner (#215).
//
// Windows has no such modes: there the user's profile folder keeps other users
// out, and a file is written as it always was.

const fs = require("fs");
const path = require("path");

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

/** Files in userData that hold a key or a token. */
const SECRET_FILES = ["keys.enc", ".env", "gnome-remote-desktop.json"];
/** A key store set aside because it could not be read still holds its keys. */
const UNREADABLE_STORE_PREFIX = "keys.enc.unreadable-";

/**
 * Write a file only its owner can read. `mode` on a write counts only when the
 * file is created, so the contents go to a new file that then takes the old
 * one's place. No moment has the contents under a wider mode, and a crash
 * leaves the old file whole.
 */
function writePrivateFile(file, contents) {
  if (process.platform === "win32") {
    fs.writeFileSync(file, contents);
    return;
  }
  const temp = `${file}.${process.pid}.tmp`;
  fs.rmSync(temp, { force: true });
  try {
    fs.writeFileSync(temp, contents, { mode: FILE_MODE, flag: "wx" });
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

/** Take other users' access away. Best effort: some filesystems have no modes. */
function restrict(target, mode) {
  try {
    const stats = fs.lstatSync(target);
    if (stats.isSymbolicLink() || (stats.mode & 0o077) === 0) return;
    fs.chmodSync(target, mode);
  } catch {}
}

/**
 * Close what an older build left open to other users: the files above, and the
 * userData folder itself, whose Local Storage holds the settings page's copy
 * of the API keys. Runs at every start, before any of them is read.
 */
function restrictStoredSecrets(userDataDir) {
  if (process.platform === "win32") return;
  restrict(userDataDir, DIR_MODE);
  let names = [];
  try {
    names = fs.readdirSync(userDataDir);
  } catch {}
  for (const name of names) {
    if (SECRET_FILES.includes(name) || name.startsWith(UNREADABLE_STORE_PREFIX)) {
      restrict(path.join(userDataDir, name), FILE_MODE);
    }
  }
}

module.exports = { writePrivateFile, restrictStoredSecrets };
