import { useCallback, useEffect, useRef, useState } from "react";
import { Lock, Phone, Search } from "lucide-react";
import type { CallListItem } from "../../types/electron";
import { useCallState } from "../../hooks/useCallState";
import { useDebouncedCallback } from "../../hooks/useDebouncedCallback";
import { isBetaFeature, useBetaFeaturesEnabled } from "../../utils/betaFeatures";
import { callDay, callTime, formatMinutes } from "../../utils/callTranscripts";
import { LiveCall } from "../calls/LiveCall";
import { SavedCallView } from "../calls/SavedCallView";
import { StartCall } from "../calls/StartCall";
import { Badge } from "../ui/badge";
import { BetaAccessLink } from "../ui/BetaAccessLink";
import { BetaBadge } from "../ui/BetaBadge";
import { InfoBox } from "../ui/InfoBox";
import { Input } from "../ui/input";
import { SectionLabel } from "../ui/SectionLabel";
import { highlightText } from "../ui/TranscriptionItem";

/** Calls written down on this PC: the one that is running, and the saved ones. */
export default function CallsPage() {
  const [betaOn] = useBetaFeaturesEnabled();
  const isUnlocked = betaOn || !isBetaFeature("calls");

  return (
    <div className="mx-auto max-w-4xl space-y-6 p-8">
      {isUnlocked ? (
        <Calls />
      ) : (
        <>
          <Header locked />
          <div className="space-y-3 rounded-xl border border-primary/20 bg-primary/5 p-6 text-center">
            <Lock size={20} aria-hidden className="mx-auto text-primary" />
            <p className="text-sm font-medium text-foreground">Calls are in beta</p>
            <p className="text-sm text-muted-foreground">
              We are still building it, so it can change between updates.
            </p>
            <BetaAccessLink className="text-sm" />
          </div>
        </>
      )}
    </div>
  );
}

function Header({ locked = false }: { locked?: boolean }) {
  return (
    <div>
      <div className="flex items-center gap-3">
        <h1 className="brand-heading text-3xl font-semibold tracking-tight text-foreground">
          Calls
        </h1>
        <BetaBadge locked={locked} />
      </div>
      <p className="mt-1 text-sm text-muted-foreground">
        Follow a Discord call as text, and search it afterwards.
      </p>
    </div>
  );
}

function Calls() {
  const state = useCallState();
  const [openId, setOpenId] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const { calls, searched, allIds } = useSavedCalls(query);

  const recording = state?.status === "recording" ? state.call : null;
  const recordingId = recording?.id ?? null;

  // When the call that was on this page ends, the page goes on with its text.
  const lastRecordingId = useRef<number | null>(null);
  useEffect(() => {
    const ended = lastRecordingId.current;
    lastRecordingId.current = recordingId;
    if (ended !== null && recordingId === null) setOpenId(ended);
  }, [recordingId]);

  // The start card answers a click on the notification, so it has to be on screen.
  const startRequested = state?.startRequested ?? false;
  useEffect(() => {
    if (startRequested) setOpenId(null);
  }, [startRequested]);

  const close = useCallback(() => setOpenId(null), []);

  if (!state) return <Header />;
  if (openId !== null) {
    return (
      <SavedCallView key={openId} id={openId} query={searched} state={state} onClose={close} />
    );
  }

  const saved = calls.filter(({ id }) => id !== recordingId);
  return (
    <>
      <Header />
      {recording ? (
        <LiveCall key={recording.id} state={state} call={recording} />
      ) : state.supported ? (
        <StartCall state={state} />
      ) : (
        <InfoBox variant="warning" className="text-sm">
          Writing down a call needs Windows 10 version 2004 or newer.
        </InfoBox>
      )}

      {allIds.some((id) => id !== recordingId) && (
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-4">
            <SectionLabel as="h2">Saved calls</SectionLabel>
            <div className="relative w-72">
              <Search
                size={16}
                aria-hidden
                className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                aria-label="Search what was said"
                placeholder="Search what was said"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                className="pl-10"
              />
            </div>
          </div>

          {saved.length > 0 ? (
            <ul className="divide-y divide-border-subtle overflow-hidden rounded-xl border border-border-subtle bg-surface-1/40">
              {saved.map((call) => (
                <li key={call.id}>
                  <CallRow call={call} query={searched} onOpen={() => setOpenId(call.id)} />
                </li>
              ))}
            </ul>
          ) : (
            searched && (
              <p className="py-8 text-center text-sm text-muted-foreground">
                Nobody said “{searched}” in a saved call.
              </p>
            )
          )}
        </section>
      )}
    </>
  );
}

/** The saved calls that match, kept up to date, a moment after the last key. */
function useSavedCalls(query: string) {
  const [searched, setSearched] = useState("");
  const [calls, setCalls] = useState<CallListItem[]>([]);
  // Without a search, so the search field stays when nothing matches.
  const [allIds, setAllIds] = useState<number[]>([]);
  const search = useDebouncedCallback((next: string) => setSearched(next.trim()), 200);

  useEffect(() => {
    search(query);
  }, [query, search]);

  useEffect(() => {
    let current = true;
    const load = async () => {
      const [all, found] = await Promise.all([
        window.electronAPI?.callList?.(),
        window.electronAPI?.callList?.(searched),
      ]);
      if (!current) return;
      setCalls(found ?? []);
      setAllIds((all ?? []).map(({ id }) => id));
    };
    void load();
    const stop = window.electronAPI?.onCallsChanged?.(() => void load());
    return () => {
      current = false;
      stop?.();
    };
  }, [searched]);

  return { calls, searched, allIds };
}

function CallRow({
  call,
  query,
  onOpen,
}: {
  call: CallListItem;
  query: string;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full items-center gap-4 px-5 py-4 text-left transition-colors hover:bg-surface-raised/50 focus-visible:bg-surface-raised/50 focus-visible:outline-none"
    >
      <Phone size={16} aria-hidden className="shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2.5 text-sm font-medium text-foreground">
          {callDay(call.startedAt)}, {callTime(call.startedAt)}
          {call.status === "finishing" && <Badge variant="info">Writing</Badge>}
          {call.status === "interrupted" && <Badge variant="warning">Not finished</Badge>}
        </span>
        {call.excerpt && (
          <span className="mt-0.5 block truncate text-sm text-muted-foreground">
            {highlightText(call.excerpt, query)}
          </span>
        )}
      </span>
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
        {call.matches
          ? `${call.matches} ${call.matches === 1 ? "line" : "lines"}`
          : formatMinutes(call.durationMs)}
      </span>
    </button>
  );
}
