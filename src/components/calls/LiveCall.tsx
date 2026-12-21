import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Square } from "lucide-react";
import type { CallLine, CallState, SavedCall } from "../../types/electron";
import { useCallDetail } from "../../hooks/useCallDetail";
import { formatClock, formatMinutes, levelPercent } from "../../utils/callTranscripts";
import { getLanguageLabel } from "../../utils/languages";
import { Button } from "../ui/button";
import { InfoBox } from "../ui/InfoBox";
import { CallLines } from "./CallLines";

// Scrolled up further than this, the user is reading and is left alone.
const FOLLOW_WITHIN_PX = 80;
const NO_LINES: CallLine[] = [];

/** The call that is being written down right now. */
export function LiveCall({ state, call }: { state: CallState; call: SavedCall }) {
  const { app } = call;
  const lines = useCallDetail(call.id)?.lines ?? NO_LINES;
  const notices = liveNotices(state, app);

  const scroller = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    const box = scroller.current;
    if (box && following.current) box.scrollTop = box.scrollHeight;
  }, [lines]);

  return (
    <section className="rounded-xl border border-border-subtle bg-surface-1/40">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 border-b border-border-subtle px-6 py-4">
        <div className="min-w-0 flex-1">
          <h2 className="flex items-center gap-2.5 text-lg font-semibold text-foreground">
            <span aria-hidden className="h-2.5 w-2.5 animate-pulse rounded-full bg-destructive" />
            Writing down the {app} call
          </h2>
          <p className="mt-0.5 text-sm text-muted-foreground tabular-nums">
            <Elapsed since={call.startedAt} /> · {getLanguageLabel(call.language)}
          </p>
        </div>
        <Levels app={app} />
        <Button onClick={() => void window.electronAPI?.callStop?.()}>
          <Square size={14} />
          Stop
        </Button>
      </div>

      {notices.length > 0 && (
        <div className="space-y-2 px-6 pt-4">
          {notices.map(({ text, variant }) => (
            <InfoBox key={text} variant={variant} role="status" className="px-4 py-2.5 text-sm">
              {text}
            </InfoBox>
          ))}
        </div>
      )}

      <div
        ref={scroller}
        tabIndex={0}
        role="region"
        aria-label="Text of the call so far"
        onScroll={({ currentTarget: box }) => {
          following.current =
            box.scrollHeight - box.scrollTop - box.clientHeight < FOLLOW_WITHIN_PX;
        }}
        className="h-[48vh] min-h-64 overflow-y-auto px-6 py-5 outline-none focus-visible:ring-1 focus-visible:ring-primary/30"
      >
        {lines.length > 0 ? (
          <CallLines call={call} lines={lines} />
        ) : (
          <p className="text-sm text-muted-foreground">
            {state.live
              ? "Listening. A line appears a moment after somebody pauses."
              : "Listening. The text is written when the call is over."}
          </p>
        )}
      </div>
    </section>
  );
}

function liveNotices(
  state: CallState,
  app: string
): { text: string; variant: "warning" | "info" }[] {
  const notices: { text: string; variant: "warning" | "info" }[] = [];
  if (state.micProblem) {
    const why = {
      blocked: "Windows does not let PrivateTranscribe use the microphone.",
      missing: "No microphone was found.",
      failed: "The microphone could not be opened.",
    }[state.micProblem];
    notices.push({
      text: `${why} Only the others are written down until it works again.`,
      variant: "warning",
    });
  }
  if (state.appSilent) {
    notices.push({
      text: `No sound from ${app} yet. If the others have been talking, press Stop and start again.`,
      variant: "warning",
    });
  }
  if (state.wholeOutput) {
    notices.push({
      text: `Windows does not hand over the sound of ${app} alone. Everything on the same headset or speaker is written down under Them, so stop music and videos.`,
      variant: "info",
    });
  }
  if (state.dictating) {
    notices.push({
      text: "You are dictating. What you dictate stays out of the call.",
      variant: "info",
    });
  }
  if (state.behindMs) {
    notices.push({
      text: `The text is ${formatMinutes(state.behindMs)} behind. Nothing is lost, and the rest is written after the call.`,
      variant: "info",
    });
  }
  return notices;
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <>{formatClock(now - since)}</>;
}

/** Shows that both sides are heard, which text a few seconds later cannot. */
function Levels({ app }: { app: string }) {
  const [levels, setLevels] = useState({ you: 0, them: 0 });
  useEffect(() => window.electronAPI?.onCallLevels?.(setLevels), []);

  return (
    <dl className="grid grid-cols-[auto_6rem] items-center gap-x-2.5 gap-y-1.5 text-xs">
      {[
        { label: "You", level: levels.you, color: "bg-primary" },
        { label: app, level: levels.them, color: "bg-info" },
      ].map(({ label, level, color }) => (
        <div key={label} className="contents">
          <dt className="text-right text-muted-foreground">{label}</dt>
          <dd className="h-1.5 overflow-hidden rounded-full bg-surface-raised">
            <div
              className={`h-full rounded-full transition-[width] duration-200 ${color}`}
              style={{ width: `${levelPercent(level)}%` }}
            />
          </dd>
        </div>
      ))}
    </dl>
  );
}
