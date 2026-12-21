import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Copy, Loader2, Trash2 } from "lucide-react";
import type { CallState, SavedCall } from "../../types/electron";
import { useCallDetail } from "../../hooks/useCallDetail";
import { useDialogs } from "../../hooks/useDialogs";
import {
  callAsText,
  callDay,
  callModel,
  callTime,
  endNotice,
  formatMinutes,
} from "../../utils/callTranscripts";
import { getLanguageLabel } from "../../utils/languages";
import { readSpokenLanguages } from "../../utils/spokenLanguages";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/dialog";
import { InfoBox } from "../ui/InfoBox";
import { useToast } from "../ui/Toast";
import { CallLines } from "./CallLines";
import { SpeakerNaming } from "./SpeakerNaming";

/** One saved call: its text, who said what, and its sound. */
export function SavedCallView({
  id,
  query,
  state,
  onClose,
}: {
  id: number;
  /** What was searched for, marked in the text. */
  query: string;
  state: CallState | null;
  onClose: () => void;
}) {
  const detail = useCallDetail(id);
  const { toast } = useToast();
  const { confirmDialog, showConfirmDialog, hideConfirmDialog } = useDialogs();
  const [finishError, setFinishError] = useState<string | null>(null);
  const deleting = useRef(false);
  const text = useRef<HTMLDivElement>(null);

  const gone = detail === null;
  useEffect(() => {
    if (!gone) return;
    if (!deleting.current) {
      toast({ title: "Nothing was saved", description: "Nobody said a word in that call." });
    }
    onClose();
  }, [gone, onClose, toast]);

  const loaded = Boolean(detail);
  useEffect(() => {
    if (loaded && query) text.current?.querySelector("mark")?.scrollIntoView({ block: "center" });
  }, [loaded, query]);

  if (!detail) return null;
  const { call, lines, unfinished } = detail;
  const working = state?.status === "finishing" && state.call?.id === id;
  // The saved call can be a moment behind the state, or the other way round.
  const writing = working || call.status === "finishing";
  const waiting = working ? state.waiting : 0;
  const notice = endNotice(call.endReason, call.app);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(callAsText(call, lines));
      toast({ title: "Copied", description: "The whole call is on the clipboard." });
    } catch {
      toast({
        title: "Copy failed",
        description: "The text is still here. Try again.",
        variant: "destructive",
      });
    }
  };

  const askDelete = () =>
    showConfirmDialog({
      title: "Delete this call?",
      description: "Its text and its sound are deleted from this PC. This cannot be undone.",
      confirmText: "Delete the call",
      variant: "destructive",
      onConfirm: async () => {
        deleting.current = true;
        if (await window.electronAPI?.callDelete?.(id)) return onClose();
        deleting.current = false;
        toast({ title: "The call was not deleted", variant: "destructive" });
      },
    });

  const askDeleteSound = () =>
    showConfirmDialog({
      title: "Delete the sound now?",
      description:
        "The text stays. Without the sound, the voices can no longer be told apart and missing lines can no longer be written.",
      confirmText: "Delete the sound",
      variant: "destructive",
      onConfirm: () => void window.electronAPI?.callDeleteSound?.(id),
    });

  const finish = async () => {
    setFinishError(null);
    const result = await window.electronAPI?.callFinishText?.(id, {
      spokenLanguages: readSpokenLanguages(),
    });
    if (result && !result.ok) {
      setFinishError(
        result.code === "busy"
          ? "Another call is being written down. Try again when it is over."
          : "The speech model this call needs is not on this PC."
      );
    }
  };

  return (
    <div className="space-y-5">
      <div>
        <Button variant="ghost" size="sm" onClick={onClose} className="-ml-3">
          <ArrowLeft size={14} />
          All calls
        </Button>
        <div className="mt-2 flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-foreground">
              {call.app} call, {callDay(call.startedAt)}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">{summary(call)}</p>
          </div>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={!lines.length}
              onClick={() => void copy()}
            >
              <Copy size={14} />
              Copy text
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={askDelete}
              className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
            >
              <Trash2 size={14} />
              Delete
            </Button>
          </div>
        </div>
      </div>

      {notice && (
        <InfoBox variant="warning" className="px-4 py-2.5 text-sm">
          {notice}
        </InfoBox>
      )}

      {writing ? (
        <InfoBox
          variant="info"
          role="status"
          className="flex items-center gap-2.5 px-4 py-2.5 text-sm"
        >
          <Loader2 size={16} aria-hidden className="shrink-0 animate-spin" />
          {waiting > 0
            ? `Writing the rest: ${waiting} ${waiting === 1 ? "line" : "lines"} left.`
            : "Writing the rest."}
        </InfoBox>
      ) : (
        call.status === "interrupted" &&
        unfinished > 0 && (
          <InfoBox
            variant="warning"
            className="flex items-center justify-between gap-4 px-4 py-2.5 text-sm"
          >
            <span>
              {unfinished} {unfinished === 1 ? "line has" : "lines have"} no text yet. The sound is
              still here.
            </span>
            <Button variant="outline" size="sm" onClick={() => void finish()}>
              Finish the text
            </Button>
          </InfoBox>
        )
      )}
      {finishError && (
        <p role="alert" className="text-sm text-destructive">
          {finishError}
        </p>
      )}

      {!writing && lines.some(({ track }) => track === "them") && (
        <SpeakerNaming key={call.id} call={call} lines={lines} state={state} />
      )}

      <div ref={text}>
        <CallLines call={call} lines={lines} query={query} />
      </div>

      {call.soundUntil && !writing && (
        <div className="flex flex-wrap items-center justify-between gap-4 border-t border-border-subtle pt-4">
          <p className="text-sm text-muted-foreground">
            The sound of the others is deleted {soundDay(call.soundUntil)} at{" "}
            {callTime(call.soundUntil)}. The text stays.
          </p>
          <Button variant="ghost" size="sm" onClick={askDeleteSound}>
            Delete the sound now
          </Button>
        </div>
      )}

      <ConfirmDialog
        open={confirmDialog.open}
        onOpenChange={(open) => {
          if (!open) hideConfirmDialog();
        }}
        title={confirmDialog.title}
        description={confirmDialog.description}
        confirmText={confirmDialog.confirmText}
        onConfirm={confirmDialog.onConfirm}
        variant={confirmDialog.variant}
      />
    </div>
  );
}

function summary(call: SavedCall): string {
  return [
    callTime(call.startedAt),
    formatMinutes(call.durationMs),
    call.language !== "auto" && getLanguageLabel(call.language),
    callModel(call).name,
  ]
    .filter(Boolean)
    .join(" · ");
}

function soundDay(at: number): string {
  return new Date(at).toDateString() === new Date().toDateString() ? "today" : "tomorrow";
}
