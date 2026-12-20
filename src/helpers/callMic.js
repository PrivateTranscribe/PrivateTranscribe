"use strict";

/**
 * CallMic - the user's own side of a call, as 16 kHz mono 16-bit PCM.
 *
 * The microphone is opened by a small hidden window that exists only while a
 * call is recorded (src/call-mic.html). It follows the same microphone choice
 * as dictation, and it does not depend on the overlay or the main window, which
 * the user can close during a call.
 *
 * Emits "data" Buffer and "problem" { code }: "blocked" (no permission),
 * "missing" (no microphone) or "failed". The page keeps trying after a problem,
 * and "data" means it is over.
 */

const path = require("path");
const EventEmitter = require("events");
const debugLogger = require("./debugLogger");

const PAGE = "call-mic.html";

class CallMic extends EventEmitter {
  /**
   * @param {object} options
   * @param {Electron.IpcMain} options.ipcMain
   * @param {() => Electron.BrowserWindow} options.createWindow
   * @param {(window: Electron.BrowserWindow, page: string) => Promise<void>} options.loadPage
   */
  constructor({ ipcMain, createWindow, loadPage, logger = debugLogger }) {
    super();
    this._ipcMain = ipcMain;
    this._createWindow = createWindow;
    this._loadPage = loadPage;
    this.logger = logger;
    this._window = null;
    this._onChunk = (event, chunk) => {
      if (!this._isOurs(event) || !chunk?.byteLength) return;
      this.emit("data", Buffer.from(chunk));
    };
    this._onProblem = (event, code) => {
      if (!this._isOurs(event)) return;
      this.logger.warn("The call's microphone has a problem", { code });
      this.emit("problem", { code: String(code) });
    };
  }

  start() {
    this._ipcMain.on("call-mic-chunk", this._onChunk);
    this._ipcMain.on("call-mic-problem", this._onProblem);
    this._open();
  }

  /** Opens the microphone from scratch, after it stopped giving sound. */
  restart() {
    this.logger.warn("The call's microphone stopped giving sound, opening it again");
    this._close();
    this._open();
  }

  stop() {
    this._ipcMain.removeListener("call-mic-chunk", this._onChunk);
    this._ipcMain.removeListener("call-mic-problem", this._onProblem);
    this._close();
  }

  _isOurs(event) {
    return !!this._window && event.sender === this._window.webContents;
  }

  _open() {
    const window = this._createWindow();
    this._window = window;
    this._loadPage(window, PAGE).catch((error) => {
      if (this._window !== window) return;
      this.logger.error("The call's microphone page did not load", { error: error.message });
      this.emit("problem", { code: "failed" });
    });
  }

  _close() {
    const window = this._window;
    this._window = null;
    if (window && !window.isDestroyed()) window.destroy();
  }
}

/** The options of that window: never shown, never focused, never throttled. */
function callMicWindowOptions() {
  return {
    width: 200,
    height: 100,
    show: false,
    focusable: false,
    skipTaskbar: true,
    title: "PrivateTranscribe",
    webPreferences: {
      preload: path.join(__dirname, "..", "..", "preload.js"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false,
    },
  };
}

module.exports = { CallMic, callMicWindowOptions };
