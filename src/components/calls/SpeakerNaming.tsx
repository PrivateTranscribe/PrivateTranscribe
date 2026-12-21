import { useState } from "react";
import { Download, Loader2, Users } from "lucide-react";
import type { CallLine, CallNamingResult, CallState, SavedCall } from "../../types/electron";
import { useSpeakerModels } from "../../hooks/useSpeakerModels";
import { formatMinutes, namingEstimateMs, speakerColor } from "../../utils/callTranscripts";
import { readSpokenLanguages } from "../../utils/spokenLanguages";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Progress } from "../ui/progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";

const NOT_SURE = "not-sure";
const COUNTS = [1, 2, 3, 4, 5, 6, 7, 8];

type NamingError = Extract<CallNamingResult, { ok: false }>["code"];

const ERROR_TEXT: Record<NamingError, string | null> = {
  busy: "Another call is being worked on. Try again when it is done.",
  "sound-deleted": "The sound of this call is deleted, so the voices can no longer be told apart.",
  "no-speech": "The others said nothing in this call.",
  "model-missing": "The speaker models are not on this PC.",
  cancelled: null,
  failed: "The voices could not be told apart. Try again, or pick how many there were.",
};

/** Splits "Them" into Speaker 1, 2, 3, and gives them names. */
export function SpeakerNaming({
  call,
  lines,
  state,
}: {
  call: SavedCall;
  lines: CallLine[];
  state: CallState | null;
}) {
  const models = useSpeakerModels();
  const [count, setCount] = useState(NOT_SURE);
  const [error, setError] = useState<NamingError | null>(null);

  const named = call.speakerCount !== null;
  const working = state?.naming?.callId === call.id;
  const elsewhere = Boolean(state?.naming) && !working;
  const hasNames = Object.keys(call.speakerNames).length > 0;

  const run = async () => {
    setError(null);
    const result = await window.electronAPI?.callNameSpeakers?.(call.id, {
      count: count === NOT_SURE ? undefined : Number(count),
      spokenLanguages: readSpokenLanguages(),
    });
    if (result && !result.ok) setError(result.code);
  };

  return (
    <section className="rounded-xl border border-border-subtle bg-surface-1/40 p-5">
      <h2 className="text-sm font-semibold text-foreground">Who said what</h2>

      {named && <SpeakerNames call={call} lines={lines} />}

      {working ? (
        <div className="mt-3 flex items-center justify-between gap-4">
          <p role="status" className="flex items-center gap-2.5 text-sm text-foreground-subtle">
            <Loader2 size={16} aria-hidden className="shrink-0 animate-spin text-primary" />
            Telling the voices apart. This takes about {formatMinutes(namingEstimateMs(lines))}, and
            you can leave this page.
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void window.electronAPI?.callCancelNaming?.()}
          >
            Cancel
          </Button>
        </div>
      ) : !call.soundUntil ? (
        !named && (
          <p className="mt-1 text-sm text-muted-foreground">{ERROR_TEXT["sound-deleted"]}</p>
        )
      ) : models.ready === false && count !== "1" ? (
        <div className="mt-3 space-y-3">
          <div className="flex items-center justify-between gap-4">
            <p className="text-sm text-foreground-subtle">
              Telling voices apart needs the speaker models. They run on this PC.
            </p>
            <Button
              variant="outline"
              size="sm"
              disabled={models.percentage !== null}
              onClick={() => void models.download()}
            >
              <Download size={14} />
              {models.percentage === null ? "Download (150 MB)" : `${models.percentage}%`}
            </Button>
          </div>
          {models.percentage !== null && <Progress value={models.percentage} className="h-1" />}
          {models.error && (
            <p role="alert" className="text-sm text-destructive">
              {models.error}
            </p>
          )}
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-1.5">
            <p id="call-speaker-count" className="text-sm text-foreground-subtle">
              How many others were in the call?
            </p>
            <Select value={count} onValueChange={setCount}>
              <SelectTrigger aria-labelledby="call-speaker-count" className="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NOT_SURE}>I am not sure</SelectItem>
                {COUNTS.map((number) => (
                  <SelectItem key={number} value={String(number)}>
                    {number}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button
            variant={named ? "outline" : "default"}
            disabled={elsewhere || models.ready === null}
            onClick={() => void run()}
          >
            <Users size={16} />
            {named ? "Tell them apart again" : "Tell the voices apart"}
          </Button>
        </div>
      )}

      {!working && !named && call.soundUntil && (
        <p className="mt-3 text-xs text-muted-foreground">
          Very short answers and people talking at once can get the wrong name.
        </p>
      )}
      {!working && named && hasNames && call.soundUntil && (
        <p className="mt-3 text-xs text-muted-foreground">
          Doing it again clears the names you typed.
        </p>
      )}
      {!working && error && ERROR_TEXT[error] && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {ERROR_TEXT[error]}
        </p>
      )}
    </section>
  );
}

function SpeakerNames({ call, lines }: { call: SavedCall; lines: CallLine[] }) {
  // The longest thing somebody said is the easiest to recognise them by.
  const longest = new Map<number, CallLine>();
  for (const line of lines) {
    if (line.speaker === null) continue;
    const before = longest.get(line.speaker);
    if (!before || line.text.length > before.text.length) longest.set(line.speaker, line);
  }
  const speakers = [...longest.entries()].sort(([a], [b]) => a - b);

  return (
    <ul className="mt-3 space-y-2.5">
      {speakers.map(([speaker, line]) => (
        <li key={speaker} className="flex items-center gap-4">
          <span className={`w-20 shrink-0 text-sm font-medium ${speakerColor(line)}`}>
            Speaker {speaker + 1}
          </span>
          <SpeakerName call={call} speaker={speaker} />
          <p className="min-w-0 flex-1 truncate text-sm text-muted-foreground" title={line.text}>
            “{line.text}”
          </p>
        </li>
      ))}
    </ul>
  );
}

function SpeakerName({ call, speaker }: { call: SavedCall; speaker: number }) {
  const saved = call.speakerNames[speaker] ?? "";
  const [draft, setDraft] = useState<string | null>(null);

  const save = async () => {
    if (draft === null) return;
    if (draft.trim() !== saved) {
      await window.electronAPI?.callRenameSpeaker?.(call.id, speaker, draft);
    }
    setDraft(null);
  };

  return (
    <Input
      aria-label={`Name of Speaker ${speaker + 1}`}
      className="w-40 shrink-0"
      placeholder="Name"
      maxLength={60}
      value={draft ?? saved}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => void save()}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
    />
  );
}
