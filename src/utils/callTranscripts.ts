import type { CallEndReason, CallLine, SavedCall } from "../types/electron";
import { getParakeetModelInfo, getWhisperModelInfo } from "../models/ModelRegistry";
import { getLanguageLabel } from "./languages";
import { isSelectableLanguage } from "./spokenLanguages";

export const CALL_LANGUAGE_KEY = "callLanguage";
/** On unless it is turned off. The main process reads it too, at startup. */
export const OFFER_CALLS_KEY = "offerCallTranscript";

// Measured on one PC, so it is only ever shown as "about".
const NAMING_SHARE_OF_SPEECH = 0.26;
// The same person after a pause this long reads better as a new paragraph.
const NEW_TURN_AFTER_MS = 30_000;

/** The language the Calls page starts on: the saved one, else the only one spoken. */
export function callLanguageDefault(stored: string | null, spokenLanguages: string[]): string {
  if (stored === "auto" || isSelectableLanguage(stored)) return stored;
  return spokenLanguages.length === 1 ? spokenLanguages[0] : "auto";
}

/** What Auto-detect listens for. */
export function autoLanguageText(spokenLanguages: string[]): string {
  if (!spokenLanguages.length) return "Auto-detect finds the language of each sentence.";
  const names = spokenLanguages.map(getLanguageLabel);
  const list = [names.slice(0, -1).join(", "), names[names.length - 1]].filter(Boolean);
  const yours = names.length > 1 ? "languages you speak" : "language you speak";
  return `Auto-detect listens to each sentence, and expects ${list.join(" or ")}, the ${yours}.`;
}

export function speakerLabel(
  line: Pick<CallLine, "track" | "speaker">,
  call: Pick<SavedCall, "speakerNames">
): string {
  if (line.track === "you") return "You";
  if (line.speaker === null) return "Them";
  return call.speakerNames[line.speaker] || `Speaker ${line.speaker + 1}`;
}

const OTHERS_COLORS = ["text-info", "text-warning", "text-foreground-subtle"];

/** One color per person, the same in the text and where the names are typed. */
export function speakerColor({ track, speaker }: Pick<CallLine, "track" | "speaker">): string {
  return track === "you" ? "text-primary" : OTHERS_COLORS[(speaker ?? 0) % OTHERS_COLORS.length];
}

export interface CallTurn {
  id: number;
  track: "you" | "them";
  speaker: number | null;
  startMs: number;
  lines: CallLine[];
}

/** Lines in a row from the same person, as one block of text. */
export function groupTurns(lines: CallLine[]): CallTurn[] {
  const turns: CallTurn[] = [];
  for (const line of lines) {
    const turn = turns[turns.length - 1];
    const before = turn?.lines[turn.lines.length - 1];
    if (
      turn &&
      before &&
      turn.track === line.track &&
      turn.speaker === line.speaker &&
      line.startMs - before.endMs < NEW_TURN_AFTER_MS
    ) {
      turn.lines.push(line);
    } else {
      const { id, track, speaker, startMs } = line;
      turns.push({ id, track, speaker, startMs, lines: [line] });
    }
  }
  return turns;
}

/**
 * Puts a line that was just written where it belongs. The two sides are written
 * one phrase at a time, so a long phrase can arrive after a later short one.
 */
export function insertLine(lines: CallLine[], line: CallLine): CallLine[] {
  const others = lines.filter(({ id }) => id !== line.id);
  let at = others.length;
  while (at > 0 && others[at - 1].startMs > line.startMs) at -= 1;
  return [...others.slice(0, at), line, ...others.slice(at)];
}

/** "4:07", or "1:02:45" from an hour up. */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}

export function formatMinutes(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return rest ? `${Math.floor(minutes / 60)} h ${rest} min` : `${minutes / 60} h`;
}

export function callDay(startedAt: number): string {
  return new Date(startedAt).toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
  });
}

export function callTime(at: number): string {
  return new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

/** The whole call as text, for another app. */
export function callAsText(call: SavedCall, lines: CallLine[]): string {
  const header = `${call.app} call, ${callDay(call.startedAt)} ${callTime(call.startedAt)}`;
  const turns = groupTurns(lines).map(
    (turn) =>
      `[${formatClock(turn.startMs)}] ${speakerLabel(turn, call)}: ${turn.lines
        .map(({ text }) => text)
        .join(" ")}`
  );
  return [header, "", ...turns].join("\n");
}

/** A level from 0 to 1 as the width of a meter, over the 60 dB that speech uses. */
export function levelPercent(level: number): number {
  if (level <= 0) return 0;
  return Math.max(0, Math.min(100, ((20 * Math.log10(level) + 60) / 60) * 100));
}

/** How long telling the others apart takes, about. */
export function namingEstimateMs(lines: CallLine[]): number {
  const speech = lines
    .filter(({ track }) => track === "them")
    .reduce((sum, { startMs, endMs }) => sum + endMs - startMs, 0);
  return speech * NAMING_SHARE_OF_SPEECH;
}

export function callModel(plan: { engine: string; model: string }): { name: string; size: string } {
  const info =
    plan.engine === "parakeet" ? getParakeetModelInfo(plan.model) : getWhisperModelInfo(plan.model);
  const name = info?.name ?? plan.model;
  return {
    name: plan.engine === "parakeet" ? name : `Whisper ${name}`,
    size: info?.size ?? "",
  };
}

/** Said only when the call ended for a reason the user did not choose. */
export function endNotice(reason: CallEndReason | null, app: string): string | null {
  switch (reason) {
    case "nobody-spoke":
      return `Nobody on ${app} said a word for half an hour, so the text ends here.`;
    case "sound-lost":
      return `The sound from ${app} stopped coming in, so the text ends here.`;
    case "detector-failed":
      return "Finding the pauses in the speech stopped working, so the text ends here.";
    case "disk-full":
      return "The disk is full, so the text ends here.";
    case "suspended":
      return "The PC went to sleep, so the text ends here.";
    case "app-quit":
      return "PrivateTranscribe closed during the call, so the text ends here.";
    default:
      return null;
  }
}
