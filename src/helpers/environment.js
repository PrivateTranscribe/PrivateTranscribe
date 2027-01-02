const path = require("path");
const fs = require("fs");
const { restrictStoredSecrets, writePrivateFile } = require("./privateFile");

/**
 * API keys that contain secrets and must be stored encrypted.
 * Everything else (provider selection, model names, hotkeys) is non-sensitive
 * and continues to live in a plain .env file.
 *
 * A saved key lives in the manager's memory, never in process.env: every child
 * process inherits process.env, and Converse runs the user's own Claude Code,
 * whose commands would read it there. process.env keeps the user's own values
 * as the app was started with them, which the getters fall back to.
 */
const SECRET_ENV_KEYS = new Set([
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "CUSTOM_TRANSCRIPTION_API_KEY",
  "CUSTOM_REASONING_API_KEY",
]);

/**
 * Non-secret settings persisted across restarts via a plain .env file.
 * These are safe to store in clear text because they contain no credentials.
 */
const PLAIN_ENV_KEYS = [
  "LOCAL_TRANSCRIPTION_PROVIDER",
  "WHISPER_FORCE_CPU",
  "PARAKEET_MODEL",
  "LOCAL_WHISPER_MODEL",
  "REASONING_PROVIDER",
  "LOCAL_REASONING_MODEL",
  "DICTATION_KEY",
  "HISTORY_LIMIT",
];

class EnvironmentManager {
  /**
   * @param {{ app: Electron.App, safeStorage: Electron.SafeStorage }} [runtime]
   *   Electron services, injectable so this class can be unit-tested without a
   *   live Electron runtime. Production callers use the default.
   *
   * Construct it after the app's `ready` event: safeStorage's async encryptor
   * starts on first use after that. The plain settings are in process.env when
   * the constructor returns; the saved keys arrive with `ready`, which every
   * public method waits for.
   */
  constructor(runtime = require("electron")) {
    const { app, safeStorage } = runtime;
    this._safeStorage = safeStorage;
    this._encryptedStorePath = path.join(app.getPath("userData"), "keys.enc");
    this._plainEnvPath = path.join(app.getPath("userData"), ".env");
    /** Known once `_checkEncryption` has run; until then false. */
    this._encryptionAvailable = false;
    /** The one encryption check, started at boot or at the first key save. */
    this._encryptionCheck = null;
    /** True once that check has answered. */
    this._encryptionChecked = false;
    /** The keys saved in the app, by SECRET_ENV_KEYS name. */
    this._secrets = new Map();
    /** keys.enc writes, one at a time, each with the keys as they are then. */
    this._storeWrites = Promise.resolve();
    restrictStoredSecrets(app.getPath("userData"));
    // 1. Plain settings (non-secrets + legacy fallback) load at once, because
    //    startup reads them from process.env right after this.
    this._loadPlainEnvFile();
    this.ready = this._loadSecrets();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Boot-time loading
  // ──────────────────────────────────────────────────────────────────────────

  async _loadSecrets() {
    // On Linux the first safeStorage call opens the desktop keyring. A session
    // with no login keyring, such as one that signs in automatically, then
    // shows GNOME's "Choose password for new keyring" window, and it did so at
    // every start with no key saved at all (#204). So on Linux the keyring is
    // asked only once there is a key to read, move or save.
    if (process.platform === "linux" && !this._hasKeyToLoad()) return;
    await this._checkEncryption();
    // Encryption unavailable (e.g. headless Linux without a keyring): the
    // plain file loaded above is the only store.
    if (!this._encryptionAvailable) return;

    // 2. Secrets from the encrypted store (override any plain-file fallback).
    await this._loadEncryptedStore();
    // 3. Sweep up secrets left in clear text by an older build or by a run
    //    that had no keyring available.
    await this._migratePlainEnvSecrets();
  }

  /**
   * Move any clear-text secrets sitting in our own .env into the encrypted
   * store, then rewrite the file without them.
   *
   * Builds before the encrypted store existed — and any run on a machine with
   * no keyring — wrote API keys to userData/.env in clear text. Once encryption
   * is available those keys would otherwise sit on disk unprotected forever,
   * because the normal save path only ever appends to the encrypted store.
   *
   * Only the app-owned file in userData is touched. The development and
   * resourcesPath .env candidates are the developer's or the installer's files,
   * so they are left alone.
   */
  async _migratePlainEnvSecrets() {
    let contents;
    try {
      if (!fs.existsSync(this._plainEnvPath)) return;
      contents = fs.readFileSync(this._plainEnvPath, "utf8");
    } catch {
      return;
    }

    const hasPlainSecret = [...SECRET_ENV_KEYS].some((key) =>
      new RegExp(`^\\s*${key}\\s*=`, "m").test(contents)
    );
    if (!hasPlainSecret) return;

    // Only rewrite the plain file once the secrets are safely encrypted,
    // otherwise a failed write here would discard the user's keys.
    if (!(await this._persistEncryptedStore())) return;
    this._persistPlainEnvFile();
  }

  /**
   * Attempt to load the encrypted key store into the saved keys.
   * Silently ignores a missing file (first run) or a corrupt file (returns
   * early so the keys from the .env fallback stand).
   *
   * A store written by the old synchronous encryptString decrypts here too.
   */
  async _loadEncryptedStore() {
    let shouldReEncrypt = false;
    try {
      if (!fs.existsSync(this._encryptedStorePath)) return;
      const cipherBuf = fs.readFileSync(this._encryptedStorePath);
      const decrypted = await this._safeStorage.decryptStringAsync(cipherBuf);
      shouldReEncrypt = Boolean(decrypted.shouldReEncrypt);
      const parsed = JSON.parse(decrypted.result);
      if (parsed && typeof parsed === "object") {
        for (const [key, value] of Object.entries(parsed)) {
          if (SECRET_ENV_KEYS.has(key) && typeof value === "string") {
            this._secrets.set(key, value);
          }
        }
      }
    } catch (err) {
      // Corrupt file or decryption failure — keep whatever plain-env loaded.
      // The file may only be unreadable for this start, so it must survive
      // the settings rewrite every window sends a few seconds after launch.
      this._encryptedStoreUnreadable = true;
      console.warn("Could not read the encrypted key store:", err.message);
      return;
    }
    // The OS rotated its key, or offers a stronger one: write the store again
    // so it stops depending on the old key.
    if (shouldReEncrypt) await this._persistEncryptedStore();
  }

  /** Asks once whether the OS can encrypt; every later call shares that answer. */
  _checkEncryption() {
    if (!this._encryptionCheck) {
      this._encryptionCheck = (async () => {
        try {
          this._encryptionAvailable = await this._safeStorage.isAsyncEncryptionAvailable();
        } catch (err) {
          console.warn("Could not check whether encryption is available:", err.message);
          this._encryptionAvailable = false;
        }
        this._encryptionChecked = true;
      })();
    }
    return this._encryptionCheck;
  }

  /** A key store on disk, or a key a plain file gave this start. */
  _hasKeyToLoad() {
    return fs.existsSync(this._encryptedStorePath) || this._hasSavedKey();
  }

  /** Whether any saved key has a value. A cleared key leaves an empty entry. */
  _hasSavedKey() {
    return [...this._secrets.values()].some(Boolean);
  }

  /**
   * A store this start could not read is never written over. Once a key is
   * saved, the old file is moved aside first, so its keys can still be
   * recovered.
   */
  _keepUnreadableEncryptedStore() {
    if (!this._encryptedStoreUnreadable) return true;
    try {
      fs.renameSync(
        this._encryptedStorePath,
        `${this._encryptedStorePath}.unreadable-${Date.now()}`
      );
    } catch (err) {
      if (err.code !== "ENOENT") {
        console.error("Failed to move the unreadable key store aside:", err.message);
        return false;
      }
    }
    this._encryptedStoreUnreadable = false;
    return true;
  }

  /**
   * Write the saved keys to the encrypted store. A key the user set in their
   * own environment is not one of them, so it is never copied in.
   * Called after every key save to keep the store in sync.
   *
   * Writes queue up, and each encrypts the keys as they are when its turn
   * comes, so two saves close together never leave the older set on disk.
   * Resolves true once this write is on disk, or when there was nothing it
   * had to write.
   */
  _persistEncryptedStore() {
    const write = this._storeWrites.then(() => this._writeEncryptedStore());
    // A write that throws must not stop the ones queued behind it.
    this._storeWrites = write.catch(() => false);
    return write;
  }

  async _writeEncryptedStore() {
    if (!this._encryptionAvailable) return false;
    // With no key to save, an unreadable store is left as it is, so the next
    // start can try it again. Nothing is lost, so this counts as saved.
    if (this._encryptedStoreUnreadable && !this._hasSavedKey()) return true;
    if (!this._keepUnreadableEncryptedStore()) return false;
    const secrets = {};
    for (const [key, value] of this._secrets) {
      if (value) secrets[key] = value;
    }
    try {
      const cipherBuf = await this._safeStorage.encryptStringAsync(JSON.stringify(secrets));
      writePrivateFile(this._encryptedStorePath, cipherBuf);
      return true;
    } catch (err) {
      // Non-fatal: in-memory value already set; worst case the key is gone on
      // next restart and the user re-enters it.
      console.error("Failed to persist encrypted key store:", err.message);
      return false;
    }
  }

  /**
   * Load the plain .env file.  Tries the userData path first; on first run the
   * file won't exist there, so falls back to legacy development/resource paths.
   * dotenv never replaces a variable that is already set, so a key the user set
   * themselves wins over the file, as before. A key the file adds becomes a
   * saved key and leaves process.env again.
   */
  _loadPlainEnvFile() {
    const ownKeys = [...SECRET_ENV_KEYS].filter((key) => process.env[key] !== undefined);
    this._readPlainEnvCandidates();
    for (const key of SECRET_ENV_KEYS) {
      if (ownKeys.includes(key) || process.env[key] === undefined) continue;
      this._secrets.set(key, process.env[key]);
      delete process.env[key];
    }
  }

  _readPlainEnvCandidates() {
    const candidates = [
      this._plainEnvPath,
      // Development
      path.join(__dirname, "..", ".env"),
      // Production legacy paths. resourcesPath only exists in a packaged app,
      // so skip them rather than throwing when it is undefined.
      ...(process.resourcesPath
        ? [
            path.join(process.resourcesPath, ".env"),
            path.join(process.resourcesPath, "app.asar.unpacked", ".env"),
            path.join(process.resourcesPath, "app", ".env"),
          ]
        : []),
    ];
    for (const envPath of candidates) {
      try {
        if (fs.existsSync(envPath)) {
          // dotenv 17 and later fill any option left unset from DOTENV_* variables
          // in the environment, so DOTENV_OVERRIDE=true would let the file beat a
          // key the user set. Every option that changes the result is pinned.
          const result = require("dotenv").config({
            path: envPath,
            quiet: true,
            override: false,
            fast: false,
            debug: false,
            encoding: "utf8",
          });
          if (!result.error) break;
        }
      } catch {
        // Try next candidate.
      }
    }
  }

  /**
   * Write non-secret settings to the plain .env file.
   * Secrets are intentionally omitted here; they live in the encrypted store.
   * On platforms where encryption is unavailable, secrets are included as a
   * safe fallback so the app remains functional.
   * Every line it does not manage is kept: the user guides tell people to add
   * debug and privacy switches here by hand. Managing those keys instead would
   * copy a dev run's process.env into the installed app, which shares this file.
   */
  _persistPlainEnvFile() {
    const header =
      "# PrivateTranscribe settings. The app rewrites its own keys and keeps every other line.";
    // dotenv's line pattern is a multiline regex, so U+2028 and U+2029 end a
    // line for it just as CR and LF do. Left in, a value from a window could
    // add a key of its choosing to the next start.
    const sanitizeEnvValue = (value) => String(value).replace(/[\r\n\u2028\u2029]+/g, "");
    const lines = [header];

    for (const key of PLAIN_ENV_KEYS) {
      if (process.env[key]) lines.push(`${key}=${sanitizeEnvValue(process.env[key])}`);
    }

    // Fallback: if encryption is unavailable, include secrets in the plain file
    // so that API keys survive restarts even without OS-keychain support. Only
    // a finished check says so; one not yet answered never writes a key here.
    if (this._encryptionChecked && !this._encryptionAvailable) {
      for (const key of SECRET_ENV_KEYS) {
        const value = this._secrets.get(key);
        if (value) lines.push(`${key}=${sanitizeEnvValue(value)}`);
      }
    }

    const kept = this._readUnmanagedPlainEnvLines(header);
    if (!kept) return false;
    if (kept.length > 0) lines.push("", ...kept);

    try {
      writePrivateFile(this._plainEnvPath, `${lines.join("\n")}\n`);
      return true;
    } catch (err) {
      console.error("Failed to persist plain env file:", err.message);
      return false;
    }
  }

  /** Null when the file is there but can't be read: writing it then would drop its lines. */
  _readUnmanagedPlainEnvLines(header) {
    let contents;
    try {
      contents = fs.readFileSync(this._plainEnvPath, "utf8");
    } catch (err) {
      if (err.code === "ENOENT") return [];
      console.error("Failed to read the plain env file, so it is left as it is:", err.message);
      return null;
    }
    const appHeaders = new Set([
      header,
      "# PrivateTranscribe — non-secret settings",
      "# Generated automatically — do not edit manually.",
      "# PrivateTranscribe Environment Variables",
      "# Privoca Environment Variables",
      "# DictateVoice Environment Variables",
      "# This file was created automatically for production use",
    ]);
    const dotenvAssignment = /^\s*(?:export\s+)?([\w.-]+)(?:\s*=|:\s)/;
    const kept = contents
      .replace(/^\uFEFF/, "")
      .split(/\r\n?|\n/)
      .filter((line) => {
        const key = dotenvAssignment.exec(line)?.[1];
        const managed = PLAIN_ENV_KEYS.includes(key) || SECRET_ENV_KEYS.has(key);
        return !managed && !appHeaders.has(line.trim());
      });
    while (kept.length > 0 && !kept[0].trim()) kept.shift();
    while (kept.length > 0 && !kept[kept.length - 1].trim()) kept.pop();
    return kept;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Internal helpers
  // ──────────────────────────────────────────────────────────────────────────

  /** A saved key, else the user's own variable of that name. */
  async _getKey(envVarName) {
    await this.ready;
    if (this._secrets.has(envVarName)) return this._secrets.get(envVarName) || "";
    return process.env[envVarName] || "";
  }

  /**
   * Resolves `{ success: false }` when a secret key could not be written to
   * disk. The key still works in memory, but is gone after the app closes, so
   * the settings screen says so.
   */
  async _saveKey(envVarName, key) {
    await this.ready;
    if (!SECRET_ENV_KEYS.has(envVarName)) {
      process.env[envVarName] = key;
      return { success: true };
    }
    // The keyring was left alone at start because no key existed. It is asked
    // before the key enters memory, so nothing written while GNOME's window is
    // open can hold the key; a save made meanwhile waits for the same answer.
    // A cleared key leaves nothing to write, but a save still waiting for that
    // answer would put its key back after the clear, so the clear waits too.
    if (key || this._encryptionCheck || this._hasSavedKey()) await this._checkEncryption();
    this._secrets.set(envVarName, key);
    if (!this._encryptionChecked) return { success: true };
    // Without encryption the plain file is the store.
    const saved = this._encryptionAvailable
      ? await this._persistEncryptedStore()
      : this._persistPlainEnvFile();
    return saved ? { success: true } : { success: false, error: "key-not-written" };
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Public API — each method resolves once the saved keys have loaded
  // ──────────────────────────────────────────────────────────────────────────

  getOpenAIKey() {
    return this._getKey("OPENAI_API_KEY");
  }
  saveOpenAIKey(key) {
    return this._saveKey("OPENAI_API_KEY", key);
  }

  getAnthropicKey() {
    return this._getKey("ANTHROPIC_API_KEY");
  }
  saveAnthropicKey(key) {
    return this._saveKey("ANTHROPIC_API_KEY", key);
  }

  getGeminiKey() {
    return this._getKey("GEMINI_API_KEY");
  }
  saveGeminiKey(key) {
    return this._saveKey("GEMINI_API_KEY", key);
  }

  getGroqKey() {
    return this._getKey("GROQ_API_KEY");
  }
  saveGroqKey(key) {
    return this._saveKey("GROQ_API_KEY", key);
  }

  getCustomTranscriptionKey() {
    return this._getKey("CUSTOM_TRANSCRIPTION_API_KEY");
  }
  saveCustomTranscriptionKey(key) {
    return this._saveKey("CUSTOM_TRANSCRIPTION_API_KEY", key);
  }

  getCustomReasoningKey() {
    return this._getKey("CUSTOM_REASONING_API_KEY");
  }
  saveCustomReasoningKey(key) {
    return this._saveKey("CUSTOM_REASONING_API_KEY", key);
  }

  getDictationKey() {
    return this._getKey("DICTATION_KEY");
  }
  saveDictationKey(key) {
    return this._saveKey("DICTATION_KEY", key);
  }

  /**
   * How well the saved keys are kept on this PC: "none" (no key saved),
   * "protected", "obfuscated" or "plain".
   *
   * On Linux a session with no keyring password still encrypts, but with
   * Chromium's fixed fallback key, which only obfuscates. Such a store starts
   * "v10", where a keyring key writes "v11". Windows and macOS write "v10"
   * for every store, so the prefix means something only on Linux.
   *
   * Without encryption a key goes to the plain file on every platform, even
   * when an older encrypted store is still on disk.
   */
  async getKeyProtection() {
    await this.ready;
    if (!this._hasSavedKey()) return "none";
    if (this._encryptionChecked && !this._encryptionAvailable) return "plain";
    if (process.platform !== "linux") return "protected";
    if (!fs.existsSync(this._encryptedStorePath)) return "plain";
    try {
      const fd = fs.openSync(this._encryptedStorePath, "r");
      const head = Buffer.alloc(3);
      fs.readSync(fd, head, 0, 3, 0);
      fs.closeSync(fd);
      return head.toString("latin1") === "v10" ? "obfuscated" : "protected";
    } catch {
      return "protected";
    }
  }

  /**
   * Persist all current keys.  Called by IPC handlers that bulk-save settings.
   * Replaces the old saveAllKeysToEnvFile().
   *
   * Rejects only when a key was lost: setup stays open on a failure, and a
   * settings file that can't be written must not keep anyone out of the app.
   */
  async saveAllKeysToEnvFile() {
    await this.ready;
    await this._persistEncryptedStore();
    const written = this._persistPlainEnvFile();
    const holdsKeys = this._encryptionChecked && !this._encryptionAvailable && this._hasSavedKey();
    if (!written && holdsKeys) throw new Error("The API keys could not be written to disk");
    return { success: true, path: this._plainEnvPath };
  }

  /**
   * Legacy helper used during first-run onboarding.  Creates the env file and
   * stores the first OpenAI key.
   */
  async createProductionEnvFile(apiKey) {
    const result = await this._saveKey("OPENAI_API_KEY", apiKey);
    this._persistPlainEnvFile();
    return { ...result, path: this._plainEnvPath };
  }
}

module.exports = EnvironmentManager;
