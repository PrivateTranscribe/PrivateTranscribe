import React, { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from "react";
import "./index.css";
import {
  Check,
  ArrowLeft,
  ChevronRight,
  Clock3,
  EyeOff,
  Settings,
  Mic2,
  Languages,
  History,
  Clipboard,
  AudioLines,
  Play,
  Pause,
  Square,
} from "lucide-react";
import { useToast } from "./components/ui/Toast";
import { useWindowDrag } from "./hooks/useWindowDrag";
import { useAudioRecording } from "./hooks/useAudioRecording";
import { useHotkey } from "./hooks/useHotkey";
import { useMicLevel } from "./hooks/useMicLevel";
import { useLevelSignal } from "./utils/levelSignal";
import { useReadAloudLevel } from "./hooks/useReadAloudLevel";
import { VOICE_BAR_HEIGHTS, voiceBarScale } from "./utils/voiceBars";
import { ReadAloudPlayer } from "./helpers/readAloudPlayer";
import { ConversePlayer } from "./helpers/conversePlayer";
import { LANGUAGE_OPTIONS, getLanguageLabel } from "./utils/languages";
import { buildQuickLanguageCodes, readSpokenLanguages } from "./utils/spokenLanguages";
import { DEFAULT_READ_ALOUD_HOTKEY } from "./utils/hotkeys";
import { readStoredReadAloudSpeed } from "./utils/readAloudSpeed";
import { getHotkeyListenerNotice } from "./utils/hotkeyListenerNotice";
import { followOverlayDrawing } from "./utils/overlayDrawing";
import { describeEngineFallback, GPU_ENGINE_ON_CPU_NOTICE } from "./utils/gpuSetupMessages";
import { VOICE_STORAGE_KEY, readStoredVoiceId } from "./models/kokoroVoices";

const OVERLAY_SNOOZE_DURATION_MS = 60 * 60 * 1000;
// Delay between showing the "overlay hidden" toast and actually hiding, so the
// user sees where the overlay can be turned back on before it disappears.
const OVERLAY_HIDE_TOAST_MS = 1800;
/** On Linux the overlay never has the focus, so no key reaches it (#218). */
const OVERLAY_TAKES_KEYS = window.electronAPI?.getPlatform?.() !== "linux";
/** How long the mouse may be off the overlay before its menu closes, on Linux. */
const MENU_LEAVE_CLOSE_MS = 600;
/** The same when a shorter submenu opened and the mouse has not moved since. */
const MENU_SHRANK_CLOSE_MS = 8000;
const LAST_TRANSCRIPT_KEY = "lastTranscriptText";
const CONTROL_PANEL_PAGE_KEY = "controlPanelInitialPage";
const CONTROL_PANEL_SETTINGS_TAB_KEY = "controlPanelInitialSettingsTab";

/**
 * Player states the overlay shows a pill for. Everything else - idle, stopped,
 * finished - means there is nothing being read, and the overlay goes back to
 * being just the dictation button.
 */
const READ_ALOUD_VISIBLE_STATUSES = new Set([
  "splitting",
  "loading-engine",
  "synthesizing",
  "playing",
  "paused",
  "error",
]);

const READ_ALOUD_STATUS_LABELS = {
  splitting: "Preparing",
  "loading-engine": "Preparing",
  synthesizing: "Preparing",
  playing: "Reading aloud",
  paused: "Paused",
  error: "Could not read that",
};

/**
 * What the pill says when a read hotkey captured nothing. Without this the
 * press is completely silent, and an empty selection is indistinguishable from
 * a shortcut that never fired.
 *
 * "non-english" is deliberately not in this table: its wording depends on the
 * detected language name carried on the event, so it is built where it is
 * rendered instead of contorting this fixed-string table to hold a template.
 */
const READ_ALOUD_NOTICE_LABELS = {
  "empty-selection": "Nothing selected to read aloud",
  unsupported: "Cannot read selections here",
};

/** Recognised reasons - anything else is silently ignored, see the handler below. */
const READ_ALOUD_KNOWN_NOTICE_REASONS = new Set([
  ...Object.keys(READ_ALOUD_NOTICE_LABELS),
  "non-english",
]);

/**
 * The bundled Read Aloud voices only speak English phonemes, so confidently
 * non-English text is blocked before synthesis rather than mispronounced.
 * `languageName` is missing only if the main process's guard somehow blocked
 * without naming a language - the sentence still has to make sense then.
 */
function nonEnglishNoticeLabel(languageName) {
  return languageName
    ? `Looks like ${languageName}, Read Aloud speaks English only`
    : "Read Aloud speaks English only";
}

/** Long enough to read, short enough to never sit in front of the next dictation. */
const READ_ALOUD_NOTICE_MS = 2500;

/** How long AI cleanup may run before the overlay says that it is running. */
const CLEANUP_ROW_DELAY_MS = 1000;

/**
 * The Converse state machine's own word for what is happening, capitalized.
 * The overlay says the state rather than interpreting it; the Converse page
 * carries the sentence that explains what each state means.
 */
const CONVERSE_STATUS_LABELS = {
  idle: "Idle",
  thinking: "Thinking",
  speaking: "Speaking",
  listening: "Listening",
};

/**
 * ── The overlay's geometry, in one place ───────────────────────────────────
 *
 * The overlay used to be three unrelated artifacts sharing a window: a round
 * button, a wide floating capsule for Read Aloud, and a Converse pill, each
 * with its own width, its own corner radius and its own gap. On screen they
 * read as three windows stacked on one another rather than as one control.
 *
 * There is one rule now, and everything below is derived from it:
 *
 *   The dictation button is the anchor. Every surface the overlay shows is a
 *   row in a single column that floats a fixed hair above that button,
 *   centred on it, and every corner in the overlay is drawn with the
 *   button's own radius.
 *
 * Every row is a STATUS capsule: it hugs its words, centred on the button,
 * never wider than the column. The Converse state, the Read Aloud player and
 * the Read Aloud notices are all this one shape: a dot, a few words, at most
 * a hairline and two tinted discs. Stretched to the column they left a dead
 * rail of empty surface either side of "Speaking", which is what made the
 * overlay look bolted on rather than built in. The player used to be a
 * full-width panel carrying the sentence being read; the sentence is now
 * shown where it lives, tinted in the source app, and only falls back to a
 * line on the capsule when that app keeps its text out of reach.
 */

/** Every overlay row is this wide. 400px window, 24px of air on each side. */
const OVERLAY_COLUMN_W = 352;

/**
 * The dictation button's radius, and therefore every radius in the overlay.
 * CSS clamps a corner to half the box, so one number gives a 44px button a
 * circle, a 32px status row a pill, and the taller player panel corners that
 * are exactly the button's arc. One rule, the whole family.
 */
const OVERLAY_RADIUS = 22;

/**
 * The resting line. When nothing is happening the button is not a 44px disc
 * on top of whatever the user is reading, it is this: a short dark line with
 * nothing in it. It grows into the circle, mostly upward, the moment there is
 * something to show - a hover, a recording, a decode, the menu, or a row
 * docked above it. The 44px hit box underneath never changes size, so the
 * anchor the column and the taskbar snap are measured from stays put.
 */
const OVERLAY_REST_W = 28;
const OVERLAY_REST_H = 6;

/**
 * Where the line rests, measured up from the bottom of the hit box. On the
 * circle's centre (19) it floated well clear of the taskbar; on the circle's
 * bottom edge (0) it hugged it. Kristian looked at both on the desktop and
 * asked for the middle, so the circle grows mostly upward from the line.
 */
const OVERLAY_REST_LIFT = 10;

/** Open and close time. Push-to-talk starts before this ends, so it stays short. */
const OVERLAY_OPEN_MS = 180;

/**
 * How long the pointer has to rest on the line before it opens. A mouse on
 * its way to the taskbar crosses the line in a few milliseconds; this keeps
 * that pass-by from popping the circle open. Closing has no delay.
 */
const OVERLAY_HOVER_OPEN_DELAY_MS = 120;

/** Between stacked rows. Small enough to read as one column, not two cards. */
const OVERLAY_ROW_GAP = 6;

/**
 * The button's top edge, measured up from the window's bottom. The button sits
 * at bottom:42 inside a 16px hover buffer and is 44px tall: 42 + 16 + 44.
 */
const OVERLAY_BUTTON_TOP = 102;

/**
 * The air between the bottom row and the button's cap. The rows used to
 * overlap the cap by 10px so the pair read as one silhouette; that worked on
 * a 352px panel and read as a collision on a 230px capsule, where the cap
 * bit a notch out of the row and the two hairline borders crossed in plain
 * view (both blind critics, then Kristian: "it looks like it's kind of
 * colliding"). A small, constant gap is the iOS answer: the capsule is a
 * thing floating above its control, not a thing the control is stuck
 * through. Same gap for every row shape, so the family stays one family.
 */
const OVERLAY_BUTTON_GAP = 8;

const OVERLAY_STACK_BOTTOM = OVERLAY_BUTTON_TOP + OVERLAY_BUTTON_GAP;

/**
 * Vertical padding of a status row. With a 12px line this is a 30px capsule,
 * against the 49px full-width row before - the "way smaller" Kristian asked
 * for on 2026-09-02.
 */
const OVERLAY_STATUS_PAD_Y = 8;

/** A status row's one line: the status word, then anything after it in a quieter tone. */
const OVERLAY_STATUS_TEXT_CLASS = "text-[12px] font-medium leading-none text-white/90";
const OVERLAY_STATUS_DETAIL_CLASS = "text-[12px] leading-none tabular-nums text-white/60";

/**
 * The stop control of a status row: a tinted disc, so the one thing in the
 * row that can be pressed looks pressable and the count next to it stays the
 * brighter of the two. Its 20px sit inside the row's padding (see the
 * negative margins at the call site), so the capsule stays one line tall.
 */
const OVERLAY_STATUS_CONTROL_CLASS =
  "flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-white/10 text-white/80 transition-colors duration-150 hover:bg-white/18 hover:text-white focus:outline-none focus:bg-white/18";

/**
 * The material every row and the command menu are made of: `--color-muted` at
 * 96%, a hairline white border, the same blur and the same shadow, so they are
 * recognisably the same surface caught in different states. The dictation
 * button deliberately sits outside this - see getMicButtonStyles.
 */
const OVERLAY_SURFACE_CLASS =
  "border border-white/12 bg-muted/96 text-white shadow-[0_6px_18px_rgba(0,0,0,0.32)] backdrop-blur-xl";

/**
 * One entrance for every surface, growing from the anchor. Rows and the menu
 * both use it, so opening the menu and starting a read are the same gesture.
 */
const OVERLAY_SURFACE_ANIMATION = "overlay-surface-in 180ms cubic-bezier(0.22, 1, 0.36, 1)";

/** Shared trailing-control button: same target, same feedback, every row. */
const OVERLAY_CONTROL_CLASS =
  "rounded-full p-1 text-white/72 transition-colors duration-150 hover:bg-white/6 hover:text-white focus:outline-none focus:bg-white/6";

/**
 * The style a row carries. `status` rows hug their content and sit centred in
 * the column; everything else stretches to the column width.
 */
function overlayRowStyle({ interactive, status = false }) {
  return {
    borderRadius: OVERLAY_RADIUS,
    paddingTop: status ? OVERLAY_STATUS_PAD_Y : undefined,
    paddingBottom: status ? OVERLAY_STATUS_PAD_Y : undefined,
    alignSelf: status ? "center" : "stretch",
    maxWidth: "100%",
    transformOrigin: "bottom center",
    animation: OVERLAY_SURFACE_ANIMATION,
    pointerEvents: interactive ? "auto" : "none",
  };
}

/**
 * The live marker in front of every status word - the one place a row uses
 * colour. Lit while something is audibly happening (speaking, listening,
 * reading), pulsing while the user is waiting on the machine (thinking,
 * preparing), dim otherwise. The same dot on the Converse capsule and the
 * Read Aloud panel is what makes them one family across two shapes.
 */
function liveDotStyle({ live, pulse, warn = false }) {
  return {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
    backgroundColor: warn
      ? "var(--color-warning)"
      : live || pulse
        ? "var(--color-primary)"
        : "rgba(255,255,255,0.4)",
    animation: pulse ? "overlay-dot-pulse 1.6s ease-in-out infinite" : undefined,
  };
}

/**
 * How far through a read or an answer the voice is, as a hairline instead of
 * a count. "3 of 8" made the listener do arithmetic to learn the one thing
 * they wanted - roughly how much is left - and Kristian asked whether the
 * digits were needed at all (2026-09-02). They are not; the fraction is. The
 * position stays on the element as data for the specs and as an aria value
 * for anyone who cannot see the bar.
 */
const OverlayProgress = ({ index, total, label, testId, inset = false, pending = false }) => {
  if (!(total > 0) && !pending) return null;
  const position = Math.min(index + 1, total);
  return (
    <span
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={pending ? undefined : position}
      data-testid={testId}
      data-position={`${position}/${total}`}
      className={`relative block h-[2px] shrink-0 overflow-hidden rounded-full bg-white/25 ${inset ? "w-full" : "ml-1 w-11"}`}
    >
      <span
        className="absolute inset-y-0 left-0 rounded-full bg-primary/85 transition-[width] duration-300 ease-out"
        style={{ width: pending ? "0%" : `${(position / total) * 100}%` }}
      />
    </span>
  );
};

function converseDotStyle(state) {
  return liveDotStyle({
    live: state === "speaking" || state === "listening",
    pulse: state === "thinking",
  });
}

function readAloudDotStyle(state) {
  return liveDotStyle({
    live: state?.status === "playing",
    pulse: ["splitting", "loading-engine", "synthesizing"].includes(state?.status),
  });
}

const SoundWaveIcon = ({ size = 16, color = "var(--color-primary)" }) => {
  return (
    <div className="flex items-center justify-center gap-[3px]">
      <div
        className="rounded-full"
        style={{ width: size * 0.2, height: size * 0.52, backgroundColor: color }}
      />
      <div
        className="rounded-full"
        style={{ width: size * 0.2, height: size, backgroundColor: color }}
      />
      <div
        className="rounded-full"
        style={{ width: size * 0.2, height: size * 0.52, backgroundColor: color }}
      />
    </div>
  );
};

/**
 * VoiceBars - voice-reactive bar visualiser rendered inside the button.
 *
 * Five bars, heights matching logo proportions, driven by a voice level (0-1).
 * They hold the logo shape exactly while nothing is being said, so any movement
 * means a voice is there. Dictating, the voice is yours: dark bars on the mint
 * disc. Read Aloud speaking, it is the app's: mint bars on the dark disc.
 */
const VoiceBars = ({ level, color = "var(--color-background)", testId }) => {
  return (
    <div
      data-testid={testId}
      aria-hidden
      style={{ display: "flex", alignItems: "center", gap: 2.5, pointerEvents: "none" }}
    >
      {VOICE_BAR_HEIGHTS.map((laidOutHeight, i) => (
        <div
          key={i}
          style={{
            width: 2,
            // Fixed height, driven by transform. See src/utils/voiceBars.js for
            // why the level must not reach the screen through layout.
            height: laidOutHeight,
            borderRadius: 2,
            backgroundColor: color,
            transform: `scaleY(${voiceBarScale(i, level)})`,
            transformOrigin: "center",
            willChange: "transform",
            // Fast transition keeps it responsive; easing keeps it elegant
            transition: "transform 60ms cubic-bezier(0.25, 0.46, 0.45, 0.94)",
          }}
        />
      ))}
    </div>
  );
};

/**
 * The button's bars while a read is on screen: mint on the dark disc and driven
 * by the voice being read, never by the microphone. The disc stays dark because
 * mint means the microphone is live. Its own component so the per-frame level
 * re-renders these five bars rather than the whole overlay.
 */
const ReadAloudVoiceBars = ({ readLevel, speaking }) => {
  const level = useReadAloudLevel(readLevel, speaking);
  return <VoiceBars level={level} color="var(--color-primary)" testId="overlay-readaloud-bars" />;
};

/**
 * The button's bars while dictating. Subscribes to the mic level itself, so
 * each frame re-renders these five bars and not the overlay around them.
 */
const MicVoiceBars = ({ micLevel }) => <VoiceBars level={useLevelSignal(micLevel)} />;

/** The mint ring inside the recording button; it brightens with the voice. */
const MicRing = ({ micLevel }) => {
  const level = useLevelSignal(micLevel);
  return (
    <div
      className="absolute inset-0 rounded-full"
      style={{
        border: `1.5px solid rgba(112,255,186,${0.25 + level * 0.4})`,
        // Subtle scale-pulse at baseline; the level adds static lift on top
        animation: "ring-pulse 2.4s ease-in-out infinite",
        // Translate ring-pulse scale relative to current halo scale
        transformOrigin: "center",
      }}
    />
  );
};

/**
 * MicHalo - the outer ambient glow rendered *around* (not inside) the button.
 *
 * A radial gradient disc that scales and brightens with micLevel, creating a
 * soft "breathing" halo effect. Positioned absolutely; pointer-events: none so
 * it never intercepts click/drag events on the button.
 */
const MicHalo = ({ micLevel }) => {
  const level = useLevelSignal(micLevel);
  const scale = 1 + level * 0.55;
  const opacity = 0.08 + level * 0.52;

  return (
    <div
      aria-hidden="true"
      style={{
        position: "absolute",
        // Slightly larger than the 44px button; centered with negative inset
        width: 68,
        height: 68,
        top: -12,
        left: -12,
        borderRadius: "50%",
        background:
          "radial-gradient(circle, rgba(112,255,186,0.85) 0%, rgba(112,255,186,0.3) 45%, transparent 72%)",
        transform: `scale(${scale})`,
        opacity,
        // 80ms transition matches the mic level smoothing without fighting it
        transition: "transform 80ms ease-out, opacity 80ms ease-out",
        pointerEvents: "none",
        zIndex: -1,
      }}
    />
  );
};

const VoiceWaveIndicator = ({ isListening }) => {
  // Static heights (non-listening) and animated heights (listening) matching logo proportions
  const staticHeights = ["6px", "11px", "18px", "13px", "8px"];
  const animatedHeights = ["9px", "16px", "26px", "18px", "11px"];

  return (
    <div className="flex items-center justify-center gap-[2px]">
      {[...Array(5)].map((_, i) => (
        <div
          key={i}
          className="w-[3px] rounded-full transition-all duration-150"
          style={{
            backgroundColor: "var(--color-primary)",
            height: isListening ? animatedHeights[i] : staticHeights[i],
            animation: isListening
              ? `wave-bar-${i} 0.6s ease-in-out ${i * 0.1}s infinite alternate`
              : "none",
          }}
        />
      ))}
      <style>{`
        @keyframes wave-bar-0 { 0% { height: 6px; } 100% { height: 9px; } }
        @keyframes wave-bar-1 { 0% { height: 8px; } 100% { height: 16px; } }
        @keyframes wave-bar-2 { 0% { height: 10px; } 100% { height: 26px; } }
        @keyframes wave-bar-3 { 0% { height: 8px; } 100% { height: 18px; } }
        @keyframes wave-bar-4 { 0% { height: 6px; } 100% { height: 11px; } }
      `}</style>
    </div>
  );
};

// eslint-disable-next-line no-unused-vars
const MenuRow = ({ icon: Icon, label, hint, trailing, disabled = false, onClick }) => {
  return (
    <button
      disabled={disabled}
      onClick={onClick}
      className={`w-full text-left px-2 py-1.5 rounded-lg transition-all duration-150 focus:outline-none ${
        disabled
          ? "opacity-45 cursor-not-allowed"
          : "hover:bg-white/6 focus:bg-white/6 active:scale-[0.995] cursor-pointer"
      }`}
    >
      <div className="flex items-center gap-2">
        <Icon size={14} className="text-white/72 shrink-0" />
        <span className="flex-1 min-w-0 text-[13px] font-medium text-white/90 leading-tight truncate">
          {label}
        </span>

        {hint && <span className="text-[11px] text-white/45 whitespace-nowrap">{hint}</span>}
        {trailing === "chevron" && <ChevronRight size={14} className="text-white/45 shrink-0" />}
        {trailing === "check" && <Check size={14} className="text-primary shrink-0" />}
      </div>
    </button>
  );
};

export default function App() {
  const [isHovered, setIsHovered] = useState(false);
  const [isCommandMenuOpen, setIsCommandMenuOpen] = useState(false);
  const [activeSubmenu, setActiveSubmenu] = useState("root");
  // Active dictation mode set by an Action Engine "dictation-mode" action.
  // null means default (no override active).
  const [activeDictationMode, setActiveDictationMode] = useState(null);
  const [spokenLanguagesRevision, setSpokenLanguagesRevision] = useState(0);
  const [selectedLanguage, setSelectedLanguage] = useState(
    () => localStorage.getItem("preferredLanguage") || "en"
  );
  const [lastTranscript, setLastTranscript] = useState(
    () => localStorage.getItem(LAST_TRANSCRIPT_KEY) || ""
  );
  const dragStartPosRef = useRef(null);
  const didMoveRef = useRef(false);
  const dragInitiatedRef = useRef(false);
  const suppressClickAfterDragRef = useRef(false);
  const interactivityRefreshTimerRef = useRef(null);

  const commandMenuRef = useRef(null);
  const buttonRef = useRef(null);
  const readAloudPillRef = useRef(null);
  const conversePillRef = useRef(null);
  // { player, sync } — the sync call re-samples the player into React state.
  const readAloudRef = useRef(null);
  // Whether the main process is currently holding the transient playback
  // shortcuts. The player is sampled four times a second; without this the
  // renderer would re-ask for the same registration on every tick.
  const readAloudKeysActiveRef = useRef(false);
  const [readAloudState, setReadAloudState] = useState(null);
  const readAloudReportedRef = useRef("");
  // Where the text being read came from, so a clipboard fallback can say so.
  const [readAloudSource, setReadAloudSource] = useState(null);
  // "empty-selection" | "unsupported" | "non-english" while the transient
  // notice pill is up.
  const [readAloudNotice, setReadAloudNotice] = useState(null);
  // The detected language name for a "non-english" notice; unused otherwise.
  const [readAloudNoticeLanguage, setReadAloudNoticeLanguage] = useState(null);
  // { state, playIndex, total } while a Converse session is running, else null.
  const [converseState, setConverseState] = useState(null);
  const { toast, dismiss: dismissToast } = useToast();
  const { isDragging, handleMouseDown, handleMouseUp } = useWindowDrag();
  useHotkey();

  // Read Aloud lives in the overlay renderer because that is where playback has
  // to survive the control panel being closed. The player mutates its own state
  // from audio callbacks and IPC continuations, outside React, so the pill
  // mirrors it by sampling — and the sampling interval only exists between a
  // speak() and the end of playback, never while the overlay is idle.
  useEffect(() => {
    const player = new ReadAloudPlayer();

    let pollTimer = null;
    const stopPolling = () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };
    // The pause/skip shortcuts exist only while a read does. This is the one
    // place that knows when that starts and stops, so it is what tells the main
    // process — and only on the edges, never on the poll tick in between.
    const syncPlaybackKeys = (active, force = false) => {
      if (!force && readAloudKeysActiveRef.current === active) return;
      readAloudKeysActiveRef.current = active;
      let hotkeys;
      try {
        hotkeys = JSON.parse(localStorage.getItem("readAloudPlaybackHotkeys") || "null");
      } catch {
        /* Use playback defaults if stored settings cannot be read. */
      }
      void window.electronAPI?.readAloudSetPlaybackActive?.(active, {
        hotkeys,
        // Read fresh on every edge rather than captured once: the toggle lives
        // in the control panel's localStorage and the overlay is long-lived, so
        // a value read at mount would be stale for the rest of the session.
        // Only an explicit "false" turns it off, so the default is on.
        duckOthers: localStorage.getItem("readAloudDuckOthers") !== "false",
      });
    };

    const syncStoredPlaybackKeys = (event) => {
      if (event.key === "readAloudPlaybackHotkeys") {
        syncPlaybackKeys(Boolean(readAloudKeysActiveRef.current), true);
      }
    };
    window.addEventListener("storage", syncStoredPlaybackKeys);

    // Report word boundaries from the audio clock. Geometry is cached in the
    // main process; unchanged ticks do not send IPC or re-render the capsule.
    const reportSentence = (state) => {
      const key = `${state.status}:${state.index}:${state.currentWord?.start ?? -1}`;
      if (readAloudReportedRef.current === key) return;
      readAloudReportedRef.current = key;
      void window.electronAPI?.readAloudReportSentence?.({
        status: state.status,
        index: state.index,
        sentence: state.currentSentence ?? null,
        word: state.currentWord ?? null,
      });
    };

    const sync = () => {
      const state = player.getState();
      const visible = READ_ALOUD_VISIBLE_STATUSES.has(state.status);
      setReadAloudState((previous) => {
        if (!visible) return null;
        if (
          previous?.status === state.status &&
          previous?.index === state.index &&
          previous?.currentWord?.start === state.currentWord?.start &&
          previous?.sentenceCount === state.sentenceCount &&
          previous?.error === state.error
        )
          return previous;
        return state;
      });
      reportSentence(state);
      // An errored read has controls to press but nothing to control, so the
      // shortcuts go back to the rest of the machine along with the buttons.
      syncPlaybackKeys(visible && state.status !== "error");
      // The source belongs to the read that is on screen. Dropping it with the
      // pill keeps a finished clipboard read from labelling the next one.
      if (!visible) {
        setReadAloudSource(null);
        stopPolling();
      }
      return state;
    };
    const startPolling = () => {
      sync();
      if (!pollTimer) pollTimer = setInterval(sync, 40);
    };

    readAloudRef.current = { player, sync: startPolling };

    // Read the control panel's saved voice and speed before each new reading.
    // Changes leave the current read alone; speak() clears cached audio so the
    // next read uses the new settings. Invalid saved values use the defaults.
    const applyStoredReadSettings = () => {
      player.voice = readStoredVoiceId(VOICE_STORAGE_KEY);
      player.speed = readStoredReadAloudSpeed();
    };
    applyStoredReadSettings();

    let noticeTimer = null;
    const clearNotice = () => {
      if (noticeTimer) {
        clearTimeout(noticeTimer);
        noticeTimer = null;
      }
      setReadAloudNotice(null);
      setReadAloudNoticeLanguage(null);
    };

    // The real feature path: the main process captures the foreground app's
    // selection and pushes the text here. Not gated on the test flag - this is
    // what a user's read hotkey ends up calling.
    const unsubscribeSpeak = window.electronAPI?.onReadAloudSpeak?.((_event, data) => {
      const text = data?.text;
      if (typeof text === "string" && text.trim()) {
        // A real read supersedes whatever the last press had to say.
        clearNotice();
        setReadAloudSource(data?.source ?? null);
        applyStoredReadSettings();
        player.speak(text);
        startPolling();
      }
    });

    // The transient playback shortcuts. The main process holds the keys; the
    // player lives here, so a press arrives as an op rather than as state.
    const unsubscribeControl = window.electronAPI?.onReadAloudControl?.((_event, data) => {
      const op = data?.op;
      if (op === "toggle") player.toggle();
      else if (op === "back") player.seek(-1);
      else if (op === "forward") player.seek(1);
      else return;
      startPolling();
    });

    // The other half of "the hotkey always answers": a capture with nothing to
    // read still puts the pill on screen, briefly, so the press is visible.
    const unsubscribeNotice = window.electronAPI?.onReadAloudNotice?.((_event, data) => {
      const reason = data?.reason;
      if (!READ_ALOUD_KNOWN_NOTICE_REASONS.has(reason)) return;
      if (noticeTimer) clearTimeout(noticeTimer);
      setReadAloudNotice(reason);
      setReadAloudNoticeLanguage(reason === "non-english" ? (data?.languageName ?? null) : null);
      noticeTimer = setTimeout(() => {
        noticeTimer = null;
        setReadAloudNotice(null);
        setReadAloudNoticeLanguage(null);
      }, READ_ALOUD_NOTICE_MS);
    });

    // The overlay is the one window that is always running, so it is what tells
    // the main process whether to hold the Read Aloud shortcut. Settings does
    // the same on change; this covers a cold start.
    void window.electronAPI?.readAloudSyncHotkey?.({
      enabled: localStorage.getItem("readAloudEnabled") === "true",
      hotkey: localStorage.getItem("readAloudHotkey") || DEFAULT_READ_ALOUD_HOTKEY,
    });

    const teardown = () => {
      stopPolling();
      clearNotice();
      syncPlaybackKeys(false);
      readAloudRef.current = null;
      if (typeof unsubscribeSpeak === "function") unsubscribeSpeak();
      if (typeof unsubscribeNotice === "function") unsubscribeNotice();
      if (typeof unsubscribeControl === "function") unsubscribeControl();
      window.removeEventListener("storage", syncStoredPlaybackKeys);
      player.dispose();
    };

    if (!window.electronAPI?.readAloudTestEnabled) {
      return teardown;
    }

    window.__readAloudTest = {
      speak: (text) => {
        // No capture happened, so there is no source to attribute this to.
        setReadAloudSource(null);
        applyStoredReadSettings();
        const result = player.speak(text);
        startPolling();
        return result;
      },
      getState: () => player.getState(),
      getFirstBufferStats: () => player.getBufferStats(0),
      clearCache: () => player.clearCache(),
      pause: () => {
        player.pause();
        sync();
      },
      resume: () => {
        player.resume();
        startPolling();
      },
      seek: (delta) => {
        player.seek(delta);
        sync();
      },
      stop: () => {
        player.stop();
        sync();
      },
    };

    return () => {
      delete window.__readAloudTest;
      teardown();
    };
  }, []);

  // Converse playback lives in the overlay for the same reason Read Aloud does:
  // it has to survive the control panel closing.
  //
  // The pill above the dictation button mirrors the main-process session, which
  // owns the state machine. The overlay learns a conversation exists from the
  // session's own events (a sentence, a turn ending, an interrupt) and only
  // then starts sampling — an overlay that polled on the chance a session might
  // one day start would poll forever for every user who never opens Converse.
  // Sampling backs off to once a second whenever nothing is being spoken.
  useEffect(() => {
    // Same reasoning as Read Aloud's applyStoredReadSettings above, except the player
    // asks for itself: it re-reads the Converse voice at every turn boundary,
    // so a change made in the control panel is heard on the next answer.
    const player = new ConversePlayer({
      resolveVoice: () => readStoredVoiceId(VOICE_STORAGE_KEY),
    });
    player.voice = readStoredVoiceId(VOICE_STORAGE_KEY);
    player.connect();

    let cancelled = false;
    let pollTimer = null;

    const stopPolling = () => {
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
    };

    const sample = async () => {
      try {
        const state = await window.electronAPI?.converseGetState?.();
        if (cancelled) return null;
        if (!state || state.running === false || state.state === "stopped") {
          setConverseState(null);
          return null;
        }
        const report = state.player || null;
        const next = {
          state: state.state,
          playIndex: report?.playIndex ?? 0,
          // Only the count the session has finished counting. While the answer
          // is still being written, `known` grows, and a "2 / 5" that turns
          // into "2 / 8" a second later is worse than no number.
          total: report?.total ?? null,
        };
        setConverseState(next);
        return next;
      } catch {
        // A dropped sample leaves the pill as it was; the next tick corrects it.
        return null;
      }
    };

    const loop = async () => {
      pollTimer = null;
      const next = await sample();
      if (cancelled || !next) return;
      const busy = next.state === "speaking" || next.state === "thinking";
      pollTimer = setTimeout(loop, busy ? 250 : 1000);
    };

    const wake = () => {
      if (cancelled || pollTimer) return;
      void loop();
    };

    const unsubscribes = [
      window.electronAPI?.onConverseSentence?.(wake),
      window.electronAPI?.onConverseTurnEnd?.(wake),
      window.electronAPI?.onConverseInterrupt?.(wake),
    ];

    if (window.electronAPI?.readAloudTestEnabled) {
      window.__converseTest = { getPlayerState: () => player.getState() };
    }

    return () => {
      cancelled = true;
      stopPolling();
      for (const off of unsubscribes) {
        if (typeof off === "function") off();
      }
      delete window.__converseTest;
      player.dispose();
    };
  }, []);

  const handleConverseInterrupt = useCallback(() => {
    void window.electronAPI?.converseInterrupt?.("interrupted from the overlay");
  }, []);

  const readAloudPlaying = readAloudState?.playing === true;
  // While a read is on screen the button shows its voice, like it shows yours
  // while dictating. An error has nothing to voice, so it keeps the logo.
  const readAloudBarsShown = Boolean(readAloudState) && readAloudState.status !== "error";
  const readReadAloudLevel = useCallback(
    () => readAloudRef.current?.player.getOutputLevel() ?? 0,
    []
  );

  // A clipboard fallback is still worth reading, but it is not what the user
  // highlighted, so the pill names it rather than passing it off as the
  // selection. Only while it is actually being read - "Preparing" and "Paused"
  // are about the player, not about where the text came from.
  const readAloudLabel =
    readAloudSource === "clipboard" && readAloudState?.status === "playing"
      ? "Reading clipboard"
      : READ_ALOUD_STATUS_LABELS[readAloudState?.status] || "Reading aloud";

  const handleReadAloudToggle = useCallback(() => {
    const handle = readAloudRef.current;
    if (!handle) return;
    handle.player.toggle();
    handle.sync();
  }, []);

  const handleReadAloudStop = useCallback(() => {
    const handle = readAloudRef.current;
    if (!handle) return;
    handle.player.stop();
    handle.sync();
  }, []);

  useEffect(() => {
    window.electronAPI?.notifyDictationOverlayReady?.();

    // Overlay visibility is owned by the main process (persisted there).
    // Migrate the legacy renderer-owned localStorage flag once, then drop it —
    // the old push-sync here could destroy a freshly re-shown overlay.
    const legacyOverlayDisabled = localStorage.getItem("overlayDisabled");
    if (legacyOverlayDisabled !== null) {
      const migrate =
        window.electronAPI?.migrateLegacyOverlayDisabled?.(legacyOverlayDisabled === "true") ??
        Promise.resolve();
      migrate
        .catch(() => {})
        .then(() => {
          localStorage.removeItem("overlayDisabled");
        });
    }
    // Legacy "hide for 1 hour" timestamp — no longer used.
    localStorage.removeItem("overlayHiddenUntil");

    // Default on: only an explicit "false" disables it (unset === on).
    const overlaySnapToTaskbar = localStorage.getItem("overlaySnapToTaskbar") !== "false";
    window.electronAPI?.setOverlaySnapToTaskbar?.(overlaySnapToTaskbar).catch(() => {});
  }, []);

  const setWindowInteractivity = useCallback((shouldCapture) => {
    window.electronAPI?.setMainWindowInteractivity?.(shouldCapture);
  }, []);

  const refreshWindowInteractivity = useCallback(() => {
    window.electronAPI?.refreshMainWindowInteractivity?.().catch(() => {});
  }, []);

  const closeContextMenu = useCallback(
    (shouldReleaseInteractivity = true) => {
      setIsCommandMenuOpen(false);
      setActiveSubmenu("root");
      if (shouldReleaseInteractivity && !isHovered) {
        setWindowInteractivity(false);
      }
    },
    [isHovered, setWindowInteractivity]
  );

  const openControlPanel = useCallback(
    async ({ page, settingsTab } = {}) => {
      if (page) {
        localStorage.setItem(CONTROL_PANEL_PAGE_KEY, page);
      } else {
        localStorage.removeItem(CONTROL_PANEL_PAGE_KEY);
      }

      if (settingsTab) {
        localStorage.setItem(CONTROL_PANEL_SETTINGS_TAB_KEY, settingsTab);
      } else {
        localStorage.removeItem(CONTROL_PANEL_SETTINGS_TAB_KEY);
      }

      try {
        if (window.electronAPI?.openControlPanel) {
          await window.electronAPI.openControlPanel({ page, settingsTab });
        }
      } finally {
        closeContextMenu();
      }
    },
    [closeContextMenu]
  );

  const handlePasteLastTranscript = useCallback(async () => {
    const text = (lastTranscript || "").trim();
    if (!text) {
      toast({
        title: "No transcript available",
        description: "Record once to enable quick paste.",
      });
      return;
    }

    await window.electronAPI?.pasteText?.(text);
    closeContextMenu();
  }, [lastTranscript, toast, closeContextMenu]);

  const handleDictationToggle = useCallback(() => {
    closeContextMenu();
  }, [closeContextMenu]);

  const {
    isRecording,
    isProcessing,
    isCleaningUp,
    isAgentSession,
    isRewriting,
    transcript,
    toggleListening,
    cancelRecording,
    cancelProcessing,
    audioManagerRef,
  } = useAudioRecording(toast, {
    onToggle: handleDictationToggle,
    dismissToast,
  });

  // A cloud model is often done within the second, and a row that comes and
  // goes on every dictation says nothing. Only a wait gets its name.
  const [cleanupRowVisible, setCleanupRowVisible] = useState(false);
  useEffect(() => {
    if (!isCleaningUp) return;
    const timer = setTimeout(() => setCleanupRowVisible(true), CLEANUP_ROW_DELAY_MS);
    return () => {
      clearTimeout(timer);
      setCleanupRowVisible(false);
    };
  }, [isCleaningUp]);

  const micLevel = useMicLevel(audioManagerRef, isRecording);

  useEffect(() => {
    if (!isRecording) return;
    window.electronAPI?.setOverlayRecording?.(true);
    return () => window.electronAPI?.setOverlayRecording?.(false);
  }, [isRecording]);

  useEffect(() => {
    setWindowInteractivity(false);
    return () => setWindowInteractivity(false);
  }, [setWindowInteractivity]);

  useEffect(() => {
    const unsubscribeFallback = window.electronAPI?.onHotkeyFallbackUsed?.((data) => {
      toast({
        title: "Hotkey Changed",
        description: data.message,
        duration: 8000,
      });
    });

    const unsubscribeFailed = window.electronAPI?.onHotkeyRegistrationFailed?.(() => {
      toast({
        title: "Hotkey Unavailable",
        description: "Could not register hotkey. Please set a different hotkey in Settings.",
        duration: 10000,
      });
    });

    const unsubscribeListener = window.electronAPI?.onWindowsPushToTalkUnavailable?.(
      (_event, data) => {
        const notice = getHotkeyListenerNotice(data);
        if (notice) toast({ ...notice, variant: "destructive", duration: 12000 });
      }
    );

    return () => {
      unsubscribeFallback?.();
      unsubscribeFailed?.();
      unsubscribeListener?.();
    };
  }, [toast]);

  // GPU→CPU transcription fallback: tell the user instead of degrading
  // silently. Fires when the CUDA engine fails to start and again when it
  // recovers (automatic retry or manual engine toggle).
  useEffect(() => {
    const unsubscribe = window.electronAPI?.onWhisperEngineFallbackChanged?.((_event, data) => {
      if (data?.active) {
        // A Windows block or a failed signature check is permanent until the
        // user acts, so it must not promise an automatic retry.
        const { title, description } = describeEngineFallback(data.kind);
        toast({
          title,
          description,
          duration: 10000,
        });
      } else if (data?.recovered) {
        toast({
          title: "GPU transcription restored",
          description: "The CUDA engine started successfully and is back in use.",
          duration: 5000,
        });
      } else if (data?.gpuEngineOnCpu) {
        toast({ ...GPU_ENGINE_ON_CPU_NOTICE, duration: 10000 });
      }
    });
    return () => unsubscribe?.();
  }, [toast]);

  // ── Action Engine: dictation-mode events ─────────────────────────────────────
  // A "dictation-mode" action broadcasts this event to switch the active mode
  // profile for subsequent transcriptions.  We surface it as a toast so the
  // user has clear visual feedback, and store it in state for future use
  // (e.g. passing it to the reasoning service).
  useEffect(() => {
    const unsubscribe = window.electronAPI?.onActionEngineDictationMode?.((mode) => {
      const normalised = typeof mode === "string" ? mode.trim() : "";
      setActiveDictationMode(normalised || null);
      // Persist to localStorage so AudioManager (a plain-JS class) can read the
      // active mode without requiring React state to be threaded through the audio
      // pipeline.  Empty string signals "no active mode override".
      localStorage.setItem("activeDictationMode", normalised || "");
      toast({
        title: normalised ? "Dictation mode activated" : "Dictation mode cleared",
        description: normalised ? `Now using "${normalised}" mode.` : "Returned to default mode.",
        duration: 3000,
      });
    });
    return () => unsubscribe?.();
  }, [toast]);
  // ── End Action Engine ─────────────────────────────────────────────────────────

  useEffect(() => {
    if (isCommandMenuOpen) {
      setWindowInteractivity(true);
    } else if (!isHovered) {
      setWindowInteractivity(false);
    }
  }, [isCommandMenuOpen, isHovered, setWindowInteractivity]);

  useEffect(() => {
    const handleVisibilityReturn = () => {
      if (document.visibilityState === "hidden") {
        return;
      }

      if (interactivityRefreshTimerRef.current) {
        clearTimeout(interactivityRefreshTimerRef.current);
      }

      // Display sleep/wake can leave Electron's forwarded mouse events stale for
      // the transparent overlay. Ask the main process to re-apply the native
      // ignore/forward state when Chromium becomes active again.
      interactivityRefreshTimerRef.current = setTimeout(() => {
        interactivityRefreshTimerRef.current = null;
        refreshWindowInteractivity();
      }, 100);
    };

    document.addEventListener("visibilitychange", handleVisibilityReturn);
    window.addEventListener("pageshow", handleVisibilityReturn);
    window.addEventListener("focus", handleVisibilityReturn);

    return () => {
      if (interactivityRefreshTimerRef.current) {
        clearTimeout(interactivityRefreshTimerRef.current);
        interactivityRefreshTimerRef.current = null;
      }
      document.removeEventListener("visibilitychange", handleVisibilityReturn);
      window.removeEventListener("pageshow", handleVisibilityReturn);
      window.removeEventListener("focus", handleVisibilityReturn);
    };
  }, [refreshWindowInteractivity]);

  useEffect(() => {
    const unsubscribe = window.electronAPI?.onWindowDragReset?.(() => {
      dragStartPosRef.current = null;
      didMoveRef.current = false;
      dragInitiatedRef.current = false;
      suppressClickAfterDragRef.current = false;
    });
    return () => unsubscribe?.();
  }, []);

  // No resize effect needed: the overlay uses a fixed 400×500 transparent window.
  // Menu, toast, and recording states expand/collapse inside the container via CSS.

  useEffect(() => {
    if (!isCommandMenuOpen) {
      return;
    }

    const handleClickOutside = (event) => {
      if (
        commandMenuRef.current &&
        !commandMenuRef.current.contains(event.target) &&
        buttonRef.current &&
        !buttonRef.current.contains(event.target)
      ) {
        closeContextMenu();
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    window.addEventListener("blur", closeContextMenu);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      window.removeEventListener("blur", closeContextMenu);
    };
  }, [isCommandMenuOpen, closeContextMenu]);

  // On Linux the overlay never has the focus, so a click in another app gives
  // it no blur. The menu closes once the mouse has been off the overlay a moment.
  useEffect(() => {
    if (!isCommandMenuOpen || OVERLAY_TAKES_KEYS) return;
    const overlay = document.documentElement;
    let timer = null;
    let pressedAt = null;
    const pressed = (event) => (pressedAt = event);
    const keepOpen = () => clearTimeout(timer);
    const closeSoon = (event) => {
      clearTimeout(timer);
      // "Hide overlay" opens a shorter menu, so the mouse that pressed it is off
      // the overlay without having moved. That is not a user who left.
      const menuLeftTheMouse =
        pressedAt &&
        Math.abs(event.clientX - pressedAt.clientX) <= 2 &&
        Math.abs(event.clientY - pressedAt.clientY) <= 2;
      timer = setTimeout(
        () => {
          setIsCommandMenuOpen(false);
          setActiveSubmenu("root");
        },
        menuLeftTheMouse ? MENU_SHRANK_CLOSE_MS : MENU_LEAVE_CLOSE_MS
      );
    };
    overlay.addEventListener("mousedown", pressed, true);
    overlay.addEventListener("mouseleave", closeSoon);
    overlay.addEventListener("mouseenter", keepOpen);
    return () => {
      clearTimeout(timer);
      overlay.removeEventListener("mousedown", pressed, true);
      overlay.removeEventListener("mouseleave", closeSoon);
      overlay.removeEventListener("mouseenter", keepOpen);
    };
  }, [isCommandMenuOpen]);

  useEffect(() => {
    const handleKeyPress = (e) => {
      // The mic can still be opening before React sees the first recording state.
      if (e.key === "Escape") {
        if (e.repeat) return;
        const recorder = audioManagerRef.current?.getState();
        const listening = isRecording || recorder?.isStartingRecording || recorder?.isRecording;
        if (isCommandMenuOpen) {
          if (activeSubmenu !== "root") {
            setActiveSubmenu("root");
          } else {
            closeContextMenu();
          }
        } else if (listening && !recorder?.isStoppingRecording) {
          cancelRecording();
        } else if (
          isProcessing ||
          isRewriting ||
          recorder?.isStoppingRecording ||
          recorder?.isProcessing
        ) {
          cancelProcessing();
        } else if (!isDragging) {
          window.electronAPI?.hideWindow?.();
        }
      }

      if (e.altKey && e.shiftKey && e.key.toLowerCase() === "z") {
        e.preventDefault();
        void handlePasteLastTranscript();
      }
    };

    document.addEventListener("keydown", handleKeyPress);
    return () => document.removeEventListener("keydown", handleKeyPress);
  }, [
    isCommandMenuOpen,
    activeSubmenu,
    closeContextMenu,
    handlePasteLastTranscript,
    audioManagerRef,
    isRecording,
    isProcessing,
    isRewriting,
    cancelRecording,
    cancelProcessing,
    isDragging,
  ]);

  // Analytics consent is handled by ControlPanelShell (dashboard window)

  useEffect(() => {
    if (!transcript || !transcript.trim()) {
      return;
    }
    const text = transcript.trim();
    setLastTranscript(text);
    localStorage.setItem(LAST_TRANSCRIPT_KEY, text);
  }, [transcript]);

  useEffect(() => {
    const syncLanguage = () => {
      setSelectedLanguage(localStorage.getItem("preferredLanguage") || "en");
      // The spoken set is read straight from localStorage rather than held in
      // state, so the quick-switch submenu needs a nudge to rebuild after the
      // control panel changes it.
      setSpokenLanguagesRevision((revision) => revision + 1);
    };

    window.addEventListener("focus", syncLanguage);
    window.addEventListener("storage", syncLanguage);
    return () => {
      window.removeEventListener("focus", syncLanguage);
      window.removeEventListener("storage", syncLanguage);
    };
  }, []);

  const quickLanguages = useMemo(() => {
    // The languages the user told us they speak, not a fixed list of the
    // world's most common ones. A Danish/English speaker used to be shown
    // Spanish, French, Portuguese and Japanese, and reached their own second
    // language through Settings.
    const spoken = readSpokenLanguages();
    const codes =
      spoken.length > 0
        ? buildQuickLanguageCodes(spoken, selectedLanguage)
        : // Nothing selected yet (an install that predates the question).
          // Keep the old worldwide shortlist rather than an empty submenu.
          [selectedLanguage, "auto", "en", "es", "fr", "de", "pt", "ja"];
    // Cap at 7 unique entries so the language submenu never overflows the WITH_MENU
    // window height (360 px).
    const uniqueCodes = [...new Set(codes)].slice(0, 7);
    return uniqueCodes
      .map((code) => LANGUAGE_OPTIONS.find((option) => option.value === code))
      .filter(Boolean);
    // spokenLanguagesRevision is a deliberate cache-buster, not a value this
    // memo reads: the spoken set lives in localStorage rather than state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedLanguage, spokenLanguagesRevision]);

  const handleSnoozeOverlay = useCallback(() => {
    closeContextMenu();
    const backAt = new Date(Date.now() + OVERLAY_SNOOZE_DURATION_MS).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
    toast({
      title: "Overlay hidden for 1 hour",
      description: `Back at ${backAt}. Dictation keeps working — restore it early from the tray icon.`,
      duration: OVERLAY_HIDE_TOAST_MS,
    });
    // Let the toast land before the window disappears.
    setTimeout(() => {
      window.electronAPI?.snoozeOverlay?.(OVERLAY_SNOOZE_DURATION_MS)?.catch?.(() => {});
    }, OVERLAY_HIDE_TOAST_MS);
  }, [closeContextMenu, toast]);

  const handleTurnOverlayOff = useCallback(() => {
    closeContextMenu();
    toast({
      title: "Overlay turned off",
      description: "Dictation keeps working. Turn it back on from the tray icon or Settings.",
      duration: OVERLAY_HIDE_TOAST_MS,
    });
    setTimeout(() => {
      window.electronAPI?.setOverlayMode?.("off")?.catch?.(() => {});
    }, OVERLAY_HIDE_TOAST_MS);
  }, [closeContextMenu, toast]);

  const handleSelectLanguage = useCallback(
    (languageCode) => {
      localStorage.setItem("preferredLanguage", languageCode);
      setSelectedLanguage(languageCode);
      toast({
        title: "Language updated",
        description: `${getLanguageLabel(languageCode)} selected for dictation.`,
        duration: 2500,
      });
      closeContextMenu();
    },
    [toast, closeContextMenu]
  );

  const openAudioInputSettings = useCallback(async () => {
    await window.electronAPI?.openSoundInputSettings?.();
    closeContextMenu();
  }, [closeContextMenu]);

  const openMicrophonePermissions = useCallback(async () => {
    await window.electronAPI?.openMicrophoneSettings?.();
    closeContextMenu();
  }, [closeContextMenu]);

  const getMicState = () => {
    if (isRecording) return "recording";
    if (isProcessing || isRewriting) return "processing";
    // A drag counts as a hover. The window follows the mouse a frame or two
    // behind, so the pointer can leave the button mid-drag and take the hover
    // with it; the button being carried must not close in the user's hand.
    if ((isHovered || isDragging) && !isRecording && !isProcessing) return "hover";
    return "idle";
  };

  const micState = getMicState();

  // Open whenever there is something to show. Idle with nothing docked above
  // it, the button rests as the line.
  const isOverlayOpen =
    micState !== "idle" ||
    isCommandMenuOpen ||
    Boolean(readAloudState) ||
    Boolean(readAloudNotice) ||
    Boolean(converseState);

  // The hit box: always 44px, always transparent. Hover, click, drag and the
  // context menu land on this, so the line is as easy to hit as the circle,
  // and the geometry everything else is measured from never moves.
  const getMicButtonStyles = () => ({
    width: 44,
    height: 44,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
    padding: 0,
    border: "none",
    background: "transparent",
  });

  // The visible shell inside the hit box. It is the anchor of the column and
  // keeps the column's geometry - OVERLAY_RADIUS resolving to a circle at 44px
  // and to a pill at the resting 6px - but not the rows' near-solid fill: the
  // button stays the lighter, translucent surface it has always been, so the
  // thing sitting on the desktop all day does not read as a solid slab.
  const getMicShellStyles = () => {
    const base = {
      position: "absolute",
      // Anchored to the bottom of the hit box. The circle fills it; the line
      // rests OVERLAY_REST_LIFT above its bottom edge, so the circle grows
      // mostly upward from the line into the spot it has always had.
      bottom: isOverlayOpen ? 0 : OVERLAY_REST_LIFT,
      left: "50%",
      transform: "translateX(-50%)",
      width: isOverlayOpen ? 44 : OVERLAY_REST_W,
      height: isOverlayOpen ? 44 : OVERLAY_REST_H,
      borderRadius: OVERLAY_RADIUS,
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      overflow: "hidden",
      transition: `width ${OVERLAY_OPEN_MS}ms ease-out, height ${OVERLAY_OPEN_MS}ms ease-out, bottom ${OVERLAY_OPEN_MS}ms ease-out, background-color 220ms ease, border-color 220ms ease, box-shadow 220ms ease`,
      // Only a hover waits before opening; everything else, and every close,
      // happens at once.
      transitionDelay: micState === "hover" ? `${OVERLAY_HOVER_OPEN_DELAY_MS}ms` : "0ms",
      backdropFilter: "blur(12px)",
      pointerEvents: "none",
    };

    switch (micState) {
      case "idle":
        return {
          ...base,
          backgroundColor: "rgba(8, 9, 8, 0.72)",
          border: "1.5px solid var(--color-border)",
          boxShadow: "none",
        };
      case "hover":
        return {
          ...base,
          backgroundColor: "rgba(8, 9, 8, 0.82)",
          border: "1.5px solid rgba(112, 255, 186, 0.28)",
          boxShadow: "none",
        };
      case "recording":
        return {
          ...base,
          backgroundColor: "var(--color-primary)",
          border: "1.5px solid rgba(112, 255, 186, 0.5)",
          boxShadow: "0 0 18px rgba(112, 255, 186, 0.24)",
        };
      case "processing":
        return {
          ...base,
          backgroundColor: "var(--color-surface-3)",
          border: "1.5px solid rgba(112, 255, 186, 0.16)",
          boxShadow: "none",
        };
      default:
        return base;
    }
  };

  // Compute fixed-window position for context menu, clamped to stay in bounds.
  // The overlay is a fixed CONTAINER_W×CONTAINER_H transparent Electron window.
  // The menu must remain within the window bounds (no OS-level repositioning).
  // Direction logic: open upward unless there is less than MENU_EST_HEIGHT px above
  // the button, in which case open downward. This prevents the menu from being
  // clipped or triggering OS window repositioning when the overlay is near the
  // top of the screen.
  const menuStyle = (() => {
    const btn = buttonRef.current;
    if (!btn) return null;
    const rect = btn.getBoundingClientRect();
    const iW = window.innerWidth;
    const iH = window.innerHeight;
    const edge = 8;

    const menuWidth = 248;
    // Conservative estimate of the tallest menu state (root + audio submenu)
    const MENU_EST_HEIGHT = 320;
    // The menu floats off the button the same way the status column does.
    const GAP = OVERLAY_BUTTON_GAP;

    const desiredLeft = rect.left + rect.width / 2 - menuWidth / 2;
    const menuLeft = Math.max(edge, Math.min(iW - menuWidth - edge, desiredLeft));

    // Space available above the button (top of button to top of window)
    const spaceAbove = rect.top - edge;
    // Space available below the button (bottom of button to bottom of window)
    const spaceBelow = iH - (rect.bottom + edge);

    if (spaceAbove >= MENU_EST_HEIGHT || spaceAbove >= spaceBelow) {
      // Open upward.
      // CSS `bottom` is distance from container bottom edge.
      // To keep menu within container: iH - bottom - MENU_EST_HEIGHT >= edge
      //   → bottom <= iH - MENU_EST_HEIGHT - edge  (cap to prevent overflow above the container)
      // Also floor at edge so menu doesn't hang below container.
      const menuBottom = iH - rect.top + GAP;
      const clampedBottom = Math.min(iH - MENU_EST_HEIGHT - edge, Math.max(edge, menuBottom));
      return {
        position: "absolute",
        left: menuLeft,
        bottom: clampedBottom,
        transformOrigin: "bottom center",
        pointerEvents: "auto",
      };
    } else {
      // Flip: open downward - clamp so menu doesn't exceed bottom of window
      const menuTop = rect.bottom + GAP;
      const clampedTop = Math.max(edge, Math.min(iH - MENU_EST_HEIGHT - edge, menuTop));
      return {
        position: "absolute",
        left: menuLeft,
        top: clampedTop,
        transformOrigin: "top center",
        pointerEvents: "auto",
      };
    }
  })();

  // The overlay window is click-through except where it declares an interactive
  // region, so the player's own buttons have to publish their rectangle the way
  // the context menu does. Without this the pill is visible and unclickable.
  useLayoutEffect(() => {
    const pill = readAloudState ? readAloudPillRef.current : null;
    const padding = 8;
    const rect = pill?.getBoundingClientRect();
    const regions = rect
      ? [
          {
            x: rect.x - padding,
            y: rect.y - padding,
            width: rect.width + padding * 2,
            height: rect.height + padding * 2,
          },
        ]
      : [];

    void window.electronAPI?.setMainWindowInteractiveRegions?.("readaloud-player", regions);
  }, [readAloudState]);

  useEffect(() => {
    return () => {
      void window.electronAPI?.setMainWindowInteractiveRegions?.("readaloud-player", []);
    };
  }, []);

  // Same contract for the Converse pill: its Interrupt button is only clickable
  // where the overlay has declared the region.
  useLayoutEffect(() => {
    const pill = converseState ? conversePillRef.current : null;
    const padding = 8;
    const rect = pill?.getBoundingClientRect();
    const regions = rect
      ? [
          {
            x: rect.x - padding,
            y: rect.y - padding,
            width: rect.width + padding * 2,
            height: rect.height + padding * 2,
          },
        ]
      : [];

    void window.electronAPI?.setMainWindowInteractiveRegions?.("converse-player", regions);
    // The Read Aloud state is a dependency even though it is not read here: the
    // Converse row sits above the Read Aloud row in the same column, so a read
    // starting or ending moves it. Without this the region would only catch up
    // on the next Converse poll, leaving Interrupt briefly unclickable.
  }, [converseState, readAloudState, readAloudNotice]);

  useEffect(() => {
    return () => {
      void window.electronAPI?.setMainWindowInteractiveRegions?.("converse-player", []);
    };
  }, []);

  // GNOME Wayland only: there the window is cut to what it draws (#240).
  useEffect(() => {
    if (!window.electronAPI?.overlayIsShaped) return undefined;
    return followOverlayDrawing((regions) => {
      void window.electronAPI.setOverlayDrawnRegions(regions);
    });
  }, []);

  useLayoutEffect(() => {
    const menu = isCommandMenuOpen ? commandMenuRef.current : null;
    const padding = 12;
    const rect = menu?.getBoundingClientRect();
    const regions = rect
      ? [
          {
            x: rect.x - padding,
            y: rect.y - padding,
            width: rect.width + padding * 2,
            height: rect.height + padding * 2,
          },
        ]
      : [];

    void window.electronAPI?.setMainWindowInteractiveRegions?.("overlay-menu", regions);
  }, [activeSubmenu, isCommandMenuOpen]);

  useEffect(() => {
    return () => {
      void window.electronAPI?.setMainWindowInteractiveRegions?.("overlay-menu", []);
    };
  }, []);

  const noticeRowVisible = Boolean(!readAloudState && readAloudNotice);

  return (
    <div className="dictation-window">
      <style>{`
        @keyframes overlay-surface-in {
          from {
            opacity: 0;
            transform: translateY(6px) scale(0.98);
          }
          to {
            opacity: 1;
            transform: translateY(0) scale(1);
          }
        }
        @keyframes overlay-dot-pulse {
          0%, 100% { opacity: 0.35; }
          50% { opacity: 1; }
        }
        @media (prefers-reduced-motion: reduce) {
          .overlay-shell, .overlay-shell > * {
            transition-duration: 0ms !important;
          }
        }
      `}</style>

      {/*
        Absolute-position root: fills the fixed 400×500 transparent Electron window.
        pointer-events: none on the root so transparent areas stay click-through;
        pointer-events: auto re-enabled only on interactive children (button, menu, toast).
      */}
      <div style={{ position: "fixed", inset: 0, pointerEvents: "none" }}>
        {/*
          Button anchor: positioned at bottom:58px, horizontally centered in the fixed
          400×500 container. The 16px padding provides a hover buffer without affecting
          the button's visual position. Menu expands upward; toast appears above via
          ToastViewport. The container never resizes - all state changes use CSS only.
        */}
        <div
          style={{
            position: "absolute",
            bottom: 42,
            left: "50%",
            transform: "translateX(-50%)",
            padding: 16,
            display: "flex",
            alignItems: "center",
            gap: 8,
            pointerEvents: "none",
            // Above the column, so the button's cap paints over the row it is
            // docked to instead of being clipped by it - and so the row's dock
            // padding never swallows a click meant for the button.
            zIndex: 2,
          }}
        >
          {/* Wrapper needed for MicHalo to sit outside the overflow:hidden button */}
          <div
            style={{ position: "relative", flexShrink: 0, pointerEvents: "auto" }}
            onMouseEnter={() => {
              setIsHovered(true);
              setWindowInteractivity(true);
            }}
            onMouseLeave={() => {
              setIsHovered(false);
              if (!isCommandMenuOpen) {
                setWindowInteractivity(false);
              }
            }}
          >
            {micState === "recording" && <MicHalo micLevel={micLevel} />}

            <button
              ref={buttonRef}
              aria-label="Dictation overlay"
              onMouseDown={(e) => {
                if (e.button !== 0) {
                  return;
                }
                closeContextMenu(false);
                dragStartPosRef.current = { x: e.clientX, y: e.clientY };
                didMoveRef.current = false;
                dragInitiatedRef.current = false;
                suppressClickAfterDragRef.current = false;
              }}
              onMouseMove={(e) => {
                if (dragStartPosRef.current && (e.buttons & 1) === 1) {
                  const dx = e.clientX - dragStartPosRef.current.x;
                  const dy = e.clientY - dragStartPosRef.current.y;
                  if (dx * dx + dy * dy > 25) {
                    didMoveRef.current = true;
                    if (!dragInitiatedRef.current) {
                      dragInitiatedRef.current = true;
                      handleMouseDown(e);
                    }
                  }
                }
              }}
              onMouseUp={(e) => {
                if (dragInitiatedRef.current) {
                  handleMouseUp(e);
                }
                dragInitiatedRef.current = false;
                dragStartPosRef.current = null;

                if (didMoveRef.current) {
                  suppressClickAfterDragRef.current = true;
                  setTimeout(() => {
                    suppressClickAfterDragRef.current = false;
                    didMoveRef.current = false;
                  }, 400);
                }
              }}
              onClick={(e) => {
                if (
                  suppressClickAfterDragRef.current ||
                  didMoveRef.current ||
                  dragInitiatedRef.current
                ) {
                  e.preventDefault();
                  return;
                }
                closeContextMenu(false);
                toggleListening();
                e.preventDefault();
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                if (!didMoveRef.current && !suppressClickAfterDragRef.current) {
                  setWindowInteractivity(true);
                  setActiveSubmenu("root");
                  setIsCommandMenuOpen((prev) => !prev);
                }
              }}
              onFocus={() => setIsHovered(true)}
              onBlur={() => setIsHovered(false)}
              style={{
                ...getMicButtonStyles(),
                cursor:
                  micState === "processing" ? "not-allowed" : isDragging ? "grabbing" : "pointer",
              }}
            >
              <div className="overlay-shell" style={getMicShellStyles()}>
                {/* The bars fade as the shell closes, so the line is empty, not a clipped logo. */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: isOverlayOpen ? 1 : 0,
                    transition: `opacity ${OVERLAY_OPEN_MS}ms ease-out`,
                    transitionDelay:
                      micState === "hover" ? `${OVERLAY_HOVER_OPEN_DELAY_MS}ms` : "0ms",
                  }}
                >
                  {micState === "recording" ? (
                    <MicVoiceBars micLevel={micLevel} />
                  ) : micState === "processing" ? (
                    <VoiceWaveIndicator isListening={true} />
                  ) : readAloudBarsShown ? (
                    <ReadAloudVoiceBars
                      readLevel={readReadAloudLevel}
                      speaking={readAloudPlaying}
                    />
                  ) : (
                    <VoiceWaveIndicator isListening={false} />
                  )}
                </div>

                {micState === "recording" && <MicRing micLevel={micLevel} />}

                {micState === "processing" && (
                  <div className="absolute inset-0 rounded-full border border-primary/15" />
                )}
              </div>
            </button>
          </div>

          {/* Agent Mode badge - shown only while an Agent Mode session is live */}
          {/* The session flag is already cleared when the rewrite runs (the
              completion callback clears it first), so the rewrite shows on its
              own flag rather than on the session. */}
          {((isAgentSession && (isRecording || isProcessing)) || isRewriting) && (
            <div
              className={`px-2 py-1 text-[10px] font-medium text-white/55 whitespace-nowrap ${OVERLAY_SURFACE_CLASS}`}
              style={{ pointerEvents: "none", flexShrink: 0, borderRadius: OVERLAY_RADIUS }}
              title={
                isRewriting
                  ? "Enhancing your coding prompt before pasting"
                  : "Dictating a prompt for your coding agent"
              }
            >
              {isRewriting ? "Enhancing coding prompt" : "Coding prompt"}
            </div>
          )}

          {/* Active dictation mode badge - shown when an Action Engine mode override is in effect */}
          {activeDictationMode && !isRecording && !isProcessing && (
            <div
              className={`px-2 py-1 text-[10px] font-medium text-white/55 whitespace-nowrap ${OVERLAY_SURFACE_CLASS}`}
              style={{ pointerEvents: "none", flexShrink: 0, borderRadius: OVERLAY_RADIUS }}
              title={`Active dictation mode: ${activeDictationMode}`}
            >
              {activeDictationMode}
            </div>
          )}
        </div>

        {/*
          The overlay column. One fixed-width stack, docked to the top of the
          dictation button, holding every surface the overlay has to show.
          Converse sits above Read Aloud when both are running, so the order on
          screen is stable and the button never moves.

          The column itself is click-through; each row opts back in only if it
          has something to press.
        */}
        {(cleanupRowVisible || readAloudState || noticeRowVisible || converseState) && (
          <div
            style={{
              position: "absolute",
              bottom: OVERLAY_STACK_BOTTOM,
              left: "50%",
              transform: "translateX(-50%)",
              width: OVERLAY_COLUMN_W,
              display: "flex",
              flexDirection: "column",
              gap: OVERLAY_ROW_GAP,
              pointerEvents: "none",
              zIndex: 1,
            }}
          >
            {/*
              AI cleanup of the dictation. Without a GPU it can take most of a
              minute, and the button looks the same as while transcribing. On
              top of the column, so the rows with buttons in them stay where
              their interactive regions were measured.
            */}
            {cleanupRowVisible && (
              <div
                data-testid="cleanup-overlay-status"
                role="status"
                className={`flex items-center gap-2 px-3.5 ${OVERLAY_SURFACE_CLASS}`}
                style={overlayRowStyle({ interactive: false, status: true })}
              >
                <span style={liveDotStyle({ live: false, pulse: true })} aria-hidden />
                <span className={`${OVERLAY_STATUS_TEXT_CLASS} whitespace-nowrap`}>
                  Cleaning up…
                </span>
              </div>
            )}

            {/*
              The Converse status: a dot, the state's own word, and while it
              speaks, how far through the answer it is and a way to stop it.
              The page carries the agent's name and the sentence that explains
              the state; the overlay only has to say what is happening now.
            */}
            {converseState && (
              <div
                ref={conversePillRef}
                data-testid="converse-overlay-state"
                data-state={converseState.state}
                className={`flex items-center gap-2 px-3.5 ${OVERLAY_SURFACE_CLASS}`}
                style={overlayRowStyle({ interactive: true, status: true })}
              >
                <span style={converseDotStyle(converseState.state)} aria-hidden />
                {/* Subject and state in one phrase: an always-on-top pill that
                    only said "Speaking" was ambiguous next to a Read Aloud row
                    that speaks too, minutes after the page that named the
                    agent was buried under other windows. */}
                <span className={`${OVERLAY_STATUS_TEXT_CLASS} whitespace-nowrap`}>
                  Claude Code
                </span>{" "}
                <span className={`${OVERLAY_STATUS_DETAIL_CLASS} -ml-1 whitespace-nowrap`}>
                  {(
                    CONVERSE_STATUS_LABELS[converseState.state] || converseState.state
                  ).toLowerCase()}
                </span>
                {converseState.state === "speaking" && (
                  <OverlayProgress
                    index={converseState.playIndex}
                    total={converseState.total}
                    label="Answer progress"
                    testId="converse-progress"
                  />
                )}
                {converseState.state === "speaking" && (
                  <button
                    aria-label="Interrupt Claude Code"
                    onClick={handleConverseInterrupt}
                    className={`${OVERLAY_STATUS_CONTROL_CLASS} -my-1 -mr-0.5 ml-1`}
                  >
                    <Square size={8} fill="currentColor" />
                  </button>
                )}
              </div>
            )}

            {/*
              The Read Aloud player is a status capsule like the others: the
              dot, the state, the hairline, pause and stop. Skipping a sentence
              is on the keys (Ctrl+Alt+←/→) rather than two more buttons; the
              hairline says where the read is. Word highlighting stays in the
              source app; missing geometry never changes the capsule's size.
            */}
            {readAloudState && (
              <div
                ref={readAloudPillRef}
                data-testid="readaloud-overlay-player"
                className={`flex items-center gap-2 pl-3 pr-1.5 ${OVERLAY_SURFACE_CLASS}`}
                style={{
                  ...overlayRowStyle({ interactive: true, status: true }),
                  paddingTop: 4,
                  paddingBottom: 4,
                }}
              >
                <span style={readAloudDotStyle(readAloudState)} aria-hidden />
                {/* Progress occupies the status column, giving the reserved
                    label space a purpose without moving the controls on pause. */}
                <div
                  className={`flex shrink-0 flex-col gap-[5px] ${readAloudState.status === "error" ? "w-[126px]" : "w-[100px]"}`}
                >
                  <span className={`${OVERLAY_STATUS_TEXT_CLASS} whitespace-nowrap`}>
                    {readAloudLabel}
                  </span>
                  {readAloudState.status !== "error" && (
                    <OverlayProgress
                      index={readAloudState.index}
                      total={readAloudState.sentenceCount}
                      label="Read progress"
                      testId="readaloud-progress"
                      inset
                      pending={["splitting", "loading-engine", "synthesizing"].includes(
                        readAloudState.status
                      )}
                    />
                  )}
                </div>
                <div className="flex items-center gap-0.5">
                  {readAloudState.status !== "error" && (
                    <button
                      aria-label={readAloudPlaying ? "Pause reading" : "Resume reading"}
                      onClick={handleReadAloudToggle}
                      className={`${OVERLAY_STATUS_CONTROL_CLASS} focus-visible:ring-1 focus-visible:ring-primary`}
                      style={{ width: 24, height: 24 }}
                    >
                      {readAloudPlaying ? (
                        <Pause size={10} fill="currentColor" strokeWidth={0} />
                      ) : (
                        <Play size={10} fill="currentColor" strokeWidth={0} />
                      )}
                    </button>
                  )}
                  <button
                    aria-label="Stop reading"
                    onClick={handleReadAloudStop}
                    className={`${OVERLAY_STATUS_CONTROL_CLASS} focus-visible:ring-1 focus-visible:ring-primary`}
                    style={{ width: 24, height: 24 }}
                  >
                    {/* The same tinted disc as the Converse capsule's stop: one
                        function, one look. Filled, because an outlined square
                        reads as a checkbox. */}
                    <Square size={8} fill="currentColor" />
                  </button>
                </div>
              </div>
            )}

            {/*
              The same row, in the state a read reaches when there was nothing
              to read. It carries no controls - there is nothing to pause - so
              it stays click-through and disappears on its own, and it never
              renders while a real read owns the slot.
            */}
            {noticeRowVisible && (
              <div
                data-testid="readaloud-overlay-notice"
                data-reason={readAloudNotice}
                className={`flex items-center gap-2 px-3.5 ${OVERLAY_SURFACE_CLASS}`}
                style={overlayRowStyle({ interactive: false, status: true })}
              >
                {/* A notice is a message, not an activity, so its dot is the
                    dim one - same slot as every other row, nothing lit. */}
                <span
                  style={liveDotStyle({
                    live: false,
                    pulse: false,
                    // Something the user has to act on (wrong language, an app
                    // we cannot read from) is amber; "nothing selected" is a
                    // nudge and stays dim.
                    warn: readAloudNotice !== "empty-selection",
                  })}
                  aria-hidden
                />
                {/* Same line height as the Converse capsule, so swapping one
                    for the other in the slot does not change the capsule's
                    height. Wraps rather than overflows: a long language name
                    would push "Read Aloud speaks English only" past the edge. */}
                <span className={OVERLAY_STATUS_TEXT_CLASS}>
                  {readAloudNotice === "non-english"
                    ? nonEnglishNoticeLabel(readAloudNoticeLanguage)
                    : READ_ALOUD_NOTICE_LABELS[readAloudNotice]}
                </span>
              </div>
            )}
          </div>
        )}

        {/* Context menu: positioned relative to full window, clamped to stay in bounds */}
        {isCommandMenuOpen && menuStyle && (
          <div
            ref={commandMenuRef}
            className={`w-[248px] p-1.5 ${OVERLAY_SURFACE_CLASS}`}
            style={{
              // Same material, same radius, same entrance as the status rows —
              // the menu is this overlay in another state, not another window.
              borderRadius: OVERLAY_RADIUS,
              animation: OVERLAY_SURFACE_ANIMATION,
              // menuStyle carries the transform-origin, because only it knows
              // whether the menu grew up out of the button or down out of it.
              ...menuStyle,
            }}
            onMouseEnter={() => setWindowInteractivity(true)}
          >
            {activeSubmenu !== "root" && (
              <button
                onClick={() => setActiveSubmenu("root")}
                className="w-full mb-1 px-2 py-1.5 rounded-lg hover:bg-white/6 transition-colors text-left text-[12px] text-white/75 flex items-center gap-2"
              >
                <ArrowLeft size={13} />
                Back
              </button>
            )}

            {activeSubmenu === "root" && (
              <>
                <MenuRow
                  icon={EyeOff}
                  label="Hide overlay"
                  trailing="chevron"
                  onClick={() => setActiveSubmenu("hide")}
                />

                <MenuRow
                  icon={Settings}
                  label="Go to settings"
                  onClick={() =>
                    void openControlPanel({ page: "settings", settingsTab: "general" })
                  }
                />

                <div className="h-px bg-white/10 mx-1 my-1.5" />

                <MenuRow
                  icon={Mic2}
                  label="Change microphone"
                  trailing="chevron"
                  onClick={() => setActiveSubmenu("audio")}
                />
                <MenuRow
                  icon={Languages}
                  label="Select language"
                  hint={getLanguageLabel(selectedLanguage)}
                  trailing="chevron"
                  onClick={() => setActiveSubmenu("language")}
                />

                <div className="h-px bg-white/10 mx-1 my-1.5" />

                <MenuRow
                  icon={History}
                  label="View transcript history"
                  onClick={() => void openControlPanel({ page: "history" })}
                />
                <MenuRow
                  icon={Clipboard}
                  label="Paste last transcript"
                  hint={OVERLAY_TAKES_KEYS ? "alt + shift + z" : undefined}
                  disabled={!lastTranscript}
                  onClick={() => void handlePasteLastTranscript()}
                />
              </>
            )}

            {activeSubmenu === "hide" && (
              <>
                <MenuRow icon={Clock3} label="Hide for 1 hour" onClick={handleSnoozeOverlay} />
                <MenuRow
                  icon={EyeOff}
                  label="Hide until I turn it back on"
                  onClick={handleTurnOverlayOff}
                />
                <p className="px-2 pt-1.5 pb-1 text-[10.5px] leading-snug text-white/45">
                  Dictation keeps working with your hotkey. Bring the overlay back from the tray
                  icon.
                </p>
              </>
            )}

            {activeSubmenu === "audio" && (
              <>
                <MenuRow
                  icon={AudioLines}
                  label="Open audio input settings"
                  onClick={() => void openAudioInputSettings()}
                />
                <MenuRow
                  icon={Mic2}
                  label="Open microphone privacy"
                  onClick={() => void openMicrophonePermissions()}
                />
                <MenuRow
                  icon={Settings}
                  label="Open PrivateTranscribe microphone settings"
                  onClick={() =>
                    void openControlPanel({ page: "settings", settingsTab: "general" })
                  }
                />
              </>
            )}

            {activeSubmenu === "language" && (
              <>
                {quickLanguages.map((language) => (
                  <MenuRow
                    key={language.value}
                    icon={Languages}
                    label={language.label}
                    trailing={selectedLanguage === language.value ? "check" : undefined}
                    onClick={() => handleSelectLanguage(language.value)}
                  />
                ))}
                <div className="h-px bg-white/10 mx-1 my-1.5" />
                <MenuRow
                  icon={Settings}
                  label="More languages in settings"
                  trailing="chevron"
                  onClick={() => void openControlPanel({ page: "dictation" })}
                />
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
