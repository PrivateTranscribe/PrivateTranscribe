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
                The history file could not be opened, so PrivateTranscribe moved it aside and
                started a new one. Dictation works as before. Everything the old file held is still
                in it:
              </p>
              <p className="mt-2 font-mono text-xs break-all select-text">{notice.savedPath}</p>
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
