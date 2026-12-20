import { useCallback, useEffect, useState } from "react";
import { Headphones, Mic, Phone, Users } from "lucide-react";
import type { CallApp, CallPlan, CallStartResult, CallState } from "../../types/electron";
import { useCallApps } from "../../hooks/useCallApps";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useSettings } from "../../hooks/useSettings";
import {
  CALL_LANGUAGE_KEY,
  OFFER_CALLS_KEY,
  autoLanguageText,
  callLanguageDefault,
  callModel,
} from "../../utils/callTranscripts";
import { getLanguageLabel } from "../../utils/languages";
import { readSpokenLanguages } from "../../utils/spokenLanguages";
import { Button } from "../ui/button";
import LanguageSelector from "../ui/LanguageSelector";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "../ui/SettingsSection";
import { Toggle } from "../ui/toggle";
import { ModelNeeded } from "./ModelNeeded";

type StartError = Extract<CallStartResult, { ok: false }>["code"];

const ERROR_TEXT: Record<StartError, string> = {
  "app-not-running": "That app has closed. Join the call and press Start again.",
  busy: "Another call is being written down already.",
  "model-missing": "The speech model for this language is not on this PC.",
  unsupported: "This needs Windows 10 version 2004 or newer.",
  "capture-failed": "The app's sound could not be recorded. Restart the app and try again.",
};

/** Everything that is decided before a call is written down. */
export function StartCall({ state }: { state: CallState }) {
  const { startRequested } = state;
  const { useLocalWhisper, localTranscriptionProvider, whisperModel } = useSettings();
  const [spoken] = useState(readSpokenLanguages);
  const [language, setLanguage] = useState(() =>
    callLanguageDefault(localStorage.getItem(CALL_LANGUAGE_KEY), spoken)
  );
  const [offers, setOffers] = useLocalStorage(OFFER_CALLS_KEY, true);
  const [plan, setPlan] = useState<CallPlan | null>(null);
  const [error, setError] = useState<StartError | null>(null);
  // whisper-server holds one model, so a call prefers the one dictation uses.
  const dictationModel =
    useLocalWhisper && localTranscriptionProvider === "whisper" ? whisperModel : null;

  const apps = useCallApps();
  const [pickedPid, setPickedPid] = useState<number | null>(null);
  const app = apps?.find(({ pid }) => pid === pickedPid) ?? apps?.find(({ likely }) => likely);

  const loadPlan = useCallback(async () => {
    const options = { language, spokenLanguages: spoken, dictationModel };
    setPlan((await window.electronAPI?.callPlan?.(options)) ?? null);
  }, [language, spoken, dictationModel]);

  useEffect(() => {
    void loadPlan();
  }, [loadPlan]);

  const start = useCallback(
    async (pid: number) => {
      setError(null);
      const result = await window.electronAPI?.callStart?.({
        app: pid,
        language,
        spokenLanguages: spoken,
        dictationModel,
      });
      if (result && !result.ok) setError(result.code);
    },
    [language, spoken, dictationModel]
  );

  // The notification was clicked. Its answer is used up here, once.
  useEffect(() => {
    if (!startRequested || !plan) return;
    void window.electronAPI?.callTakeStartRequest?.().then((pid) => {
      if (pid && plan.ready) void start(pid);
    });
  }, [startRequested, plan, start]);

  const changeLanguage = (next: string) => {
    localStorage.setItem(CALL_LANGUAGE_KEY, next);
    setError(null);
    setLanguage(next);
  };

  const starting = state.status === "starting";

  return (
    <section className="rounded-xl border border-border-subtle bg-surface-1/40">
      <div className="space-y-5 p-6">
        <div>
          <h2 className="text-lg font-semibold text-foreground">Write down a call</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Your microphone and the sound from the app become two separate sides of one text. It
            happens on this PC, and nothing is sent anywhere.
          </p>
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <div className="w-64 space-y-1.5">
            <p id="call-app" className="text-sm font-medium text-foreground">
              App the call is in
            </p>
            <Select
              value={app ? String(app.pid) : ""}
              onValueChange={(pid) => setPickedPid(Number(pid))}
              disabled={!apps?.length}
            >
              <SelectTrigger aria-labelledby="call-app">
                <SelectValue placeholder={apps?.length ? "Choose an app" : "No app uses sound"} />
              </SelectTrigger>
              <SelectContent>
                {apps?.map(({ pid, label }) => (
                  <SelectItem key={pid} value={String(pid)}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="w-64 space-y-1.5">
            <p className="text-sm font-medium text-foreground">Language spoken in the call</p>
            <LanguageSelector
              value={language}
              onChange={changeLanguage}
              priorityCodes={["auto", ...spoken]}
            />
          </div>
          <Button
            size="lg"
            disabled={!plan?.ready || !app || starting}
            onClick={() => app && void start(app.pid)}
          >
            <Phone size={16} />
            {starting ? "Starting…" : "Start"}
          </Button>
        </div>

        {plan && !plan.ready && (
          <ModelNeeded
            plan={plan}
            language={language === "auto" ? null : getLanguageLabel(language)}
            onReady={() => void loadPlan()}
          />
        )}
        <div className="space-y-1 text-xs text-muted-foreground">
          {apps && <p>{appText(app, apps)}</p>}
          {plan?.ready && language === "auto" && <p>{autoLanguageText(spoken)}</p>}
          {plan?.ready && <p>{engineText(plan)}</p>}
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {ERROR_TEXT[error]}
          </p>
        )}

        <ul className="space-y-2 text-sm text-foreground-subtle">
          <li className="flex gap-2.5">
            <Headphones size={16} aria-hidden className="mt-0.5 shrink-0 text-muted-foreground" />
            Wear headphones. With loudspeakers, your microphone hears the others too, and their
            words are written twice.
          </li>
          <li className="flex gap-2.5">
            <Mic size={16} aria-hidden className="mt-0.5 shrink-0 text-muted-foreground" />
            What you say is written down while you are muted in the call too. Only your dictations
            are left out.
          </li>
          <li className="flex gap-2.5">
            <Users size={16} aria-hidden className="mt-0.5 shrink-0 text-muted-foreground" />
            Tell the others that you are writing the call down.
          </li>
        </ul>
      </div>

      <div className="border-t border-border-subtle px-6 py-4">
        <SettingsRow
          label="Ask when a call starts"
          description="Shows a notification when Discord, Teams, Zoom or Slack starts using your microphone. For a meeting in the browser, press Start yourself."
        >
          <Toggle checked={offers} onChange={setOffers} />
        </SettingsRow>
      </div>
    </section>
  );
}

function appText(app: CallApp | undefined, apps: CallApp[]): string {
  if (!apps.length) return "Join the call first. The app shows up here once it uses sound.";
  if (!app) return "Choose the app you hear the others in.";
  if (app.browser) {
    return `Writes down the sound of every tab in ${app.label}, so stop other videos and music in it.`;
  }
  // See windows-app-audio.cs: Teams marks its sound as a call.
  if (app.id?.startsWith("teams")) {
    return `Windows may not hand over the sound of ${app.label} alone. Then everything on the same headset or speaker is written down, so stop music and videos.`;
  }
  return `Writes down the sound from ${app.label}.`;
}

function engineText(plan: CallPlan): string {
  const { name } = callModel(plan);
  if (plan.engine === "parakeet") {
    return `Uses ${name} on your processor. The text follows the call.`;
  }
  return plan.live
    ? `Uses ${name} on your graphics card, which a game also needs. The text follows the call.`
    : `Uses ${name} on your processor, which cannot keep up with a call. The text comes when the call is over.`;
}
