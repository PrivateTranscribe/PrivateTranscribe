import { useEffect, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Button } from "./ui/button";

type RecoveryNotice = {
  savedPath: string | null;
  inMemory: boolean;
  at: string | null;
};

/**
 * Shown when the history file could not be opened at startup and was moved
 * aside. It stays until the user dismisses it, so a launch that started the
 * control panel hidden still tells them the next time they open it.
 */
export default function HistoryRecoveryNotice() {
  const [notice, setNotice] = useState<RecoveryNotice | null>(null);

  useEffect(() => {
    let cancelled = false;
    window.electronAPI
      ?.getHistoryRecoveryNotice?.()
      .then((value) => {
        if (!cancelled) setNotice(value ?? null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  if (!notice) return null;

  const dismiss = () => {
    setNotice(null);
    void window.electronAPI?.dismissHistoryRecoveryNotice?.().catch(() => {});
  };

  return (
    <div className="px-6 pt-4" data-testid="history-recovery-notice">
      <Alert className="border-warning/40 bg-surface-1">
        <AlertTitle>
          {notice.savedPath ? "History started fresh" : "History is not being saved"}
        </AlertTitle>
        <AlertDescription>
          {notice.savedPath ? (
            <>
              <p>
                PrivateTranscribe could not open its history file, so it moved the file aside and
                started a new one. Dictation works as before and your dictionary is kept. History,
                stats, Correction Memory and Action Engine actions start empty. The old ones are
                still in the saved file:
              </p>
              <p className="mt-2 font-mono text-xs break-all select-text">{notice.savedPath}</p>
              <p className="mt-2">
                You can delete that file when you no longer need it. It holds your old transcripts,
                and Clear history does not remove it.
              </p>
            </>
          ) : (
            <p>
              The history file could not be opened or moved aside. Dictation works, but history is
              kept only until PrivateTranscribe closes.
            </p>
          )}
          <div className="mt-3">
            <Button size="sm" variant="outline" onClick={dismiss}>
              Dismiss
            </Button>
          </div>
        </AlertDescription>
      </Alert>
    </div>
  );
}
