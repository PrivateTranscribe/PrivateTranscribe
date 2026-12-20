import { useCallback, useEffect, useState } from "react";
import { Headphones, Mic, Phone, Users } from "lucide-react";
import type { CallPlan, CallStartResult, CallState } from "../../types/electron";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useSettings } from "../../hooks/useSettings";
import {
  CALL_LANGUAGE_KEY,
  OFFER_CALLS_KEY,
  callLanguageDefault,
  callModel,
} from "../../utils/callTranscripts";
import { getLanguageLabel } from "../../utils/languages";
import { readSpokenLanguages } from "../../utils/spokenLanguages";
import { Button } from "../ui/button";
import LanguageSelector from "../ui/LanguageSelector";
import { SettingsRow } from "../ui/SettingsSection";
import { Toggle } from "../ui/toggle";
import { ModelNeeded } from "./ModelNeeded";

type StartError = Extract<CallStartResult, { ok: false }>["code"];

function startErrorText(code: StartError, app: string): string {
  switch (code) {
    case "app-not-running":
      return `${app} is not running. Open it, join the call and press Start again.`;
    case "busy":
      return "Another call is being written down already.";
    case "model-missing":
      return "The speech model for this language is not on this PC.";
    case "unsupported":
      return "This needs Windows 10 version 2004 or newer.";
    default:
      return `The sound from ${app} could not be recorded. Restart ${app} and try again.`;
  }
}

/** Everything that is decided before a call is written down. */
export function StartCall({ state }: { state: CallState }) {
  const { app, startRequested } = state;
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

  const loadPlan = useCallback(async () => {
    setPlan((await window.electronAPI?.callPlan?.({ language, dictationModel })) ?? null);
  }, [language, dictationModel]);

  useEffect(() => {
    void loadPlan();
  }, [loadPlan]);

  const start = useCallback(async () => {
    setError(null);
    const result = await window.electronAPI?.callStart?.({ language, dictationModel });
    if (result && !result.ok) setError(result.code);
  }, [language, dictationModel]);

  // The notification was clicked. Its answer is used up here, once.
  useEffect(() => {
    if (!startRequested || !plan) return;
    void window.electronAPI?.callTakeStartRequest?.().then((requested) => {
      if (requested && plan.ready) void start();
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
          <h2 className="text-lg font-semibold text-foreground">Write down a {app} call</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Your microphone and the sound from {app} become two separate sides of one text. It
            happens on this PC, and nothing is sent anywhere.
          </p>
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <div className="w-64 space-y-1.5">
            <p className="text-sm font-medium text-foreground">Language spoken in the call</p>
            <LanguageSelector
              value={language}
              onChange={changeLanguage}
              priorityCodes={spoken}
              allowAuto={false}
            />
          </div>
          <Button size="lg" disabled={!plan?.ready || starting} onClick={() => void start()}>
            <Phone size={16} />
            {starting ? "Starting…" : "Start"}
          </Button>
        </div>

        {plan && !plan.ready && (
          <ModelNeeded
            plan={plan}
            language={getLanguageLabel(language)}
            onReady={() => void loadPlan()}
          />
        )}
        {plan?.ready && <p className="text-xs text-muted-foreground">{engineText(plan)}</p>}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {startErrorText(error, app)}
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
            What you say is written down while you are muted in {app} too. Only your dictations are
            left out.
          </li>
          <li className="flex gap-2.5">
            <Users size={16} aria-hidden className="mt-0.5 shrink-0 text-muted-foreground" />
            Tell the others that you are writing the call down.
          </li>
        </ul>
      </div>

      <div className="border-t border-border-subtle px-6 py-4">
        <SettingsRow
          label={`Ask when a ${app} call starts`}
          description={`Shows a notification when ${app} starts using your microphone.`}
        >
          <Toggle
            aria-label={`Ask when a ${app} call starts`}
            checked={offers}
            onChange={setOffers}
          />
        </SettingsRow>
      </div>
    </section>
  );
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
