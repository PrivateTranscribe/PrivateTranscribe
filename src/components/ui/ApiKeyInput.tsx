import React, { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { Input } from "./input";
import { flushApiKeySaves, useApiKeyActivity, type ApiKeyId } from "../../utils/apiKeySaveState";

interface ApiKeyInputProps {
  /** Which key this field holds, so it can show that key's save. */
  keyId: ApiKeyId;
  apiKey: string;
  setApiKey: (key: string) => void;
  className?: string;
  placeholder?: string;
  label?: string;
  helpText?: React.ReactNode;
  variant?: "default" | "purple";
  /** False while the key's latest save did not reach the disk; hides the tick. */
  saved?: boolean;
}

export default function ApiKeyInput({
  keyId,
  apiKey,
  setApiKey,
  className = "",
  placeholder = "sk-...",
  label = "API Key",
  helpText = "Get your API key from platform.openai.com",
  variant = "default",
  saved = true,
}: ApiKeyInputProps) {
  const activity = useApiKeyActivity(keyId);
  const hasKey = apiKey.length > 0 && saved && !activity;
  const waitingForKeyring = useWaitingForKeyring(activity === "saving");
  const protection = useKeyProtection(hasKey, apiKey);
  const variantClasses = variant === "purple" ? "border-primary focus:border-primary" : "";

  return (
    <div className={className}>
      {label && <label className="block text-xs font-medium text-foreground mb-1">{label}</label>}
      <div className="relative">
        <Input
          type="password"
          aria-label={label || "API key"}
          placeholder={placeholder}
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          onBlur={flushApiKeySaves}
          onKeyDown={(e) => {
            if (e.key === "Enter") flushApiKeySaves();
          }}
          className={`h-8 text-sm ${hasKey ? "pr-8" : ""} ${variantClasses}`}
        />
        {hasKey && (
          <div className="absolute right-2.5 top-1/2 -translate-y-1/2">
            <Check className="w-3.5 h-3.5 text-success" />
          </div>
        )}
      </div>
      {helpText && <p className="text-[11px] text-muted-foreground/70 mt-1">{helpText}</p>}
      {waitingForKeyring && (
        <p className="text-[11px] text-warning mt-1" role="status">
          Waiting for the keyring…
        </p>
      )}
      {protection && PROTECTION_NOTES[protection] && (
        <p className="text-[11px] text-warning mt-1" data-testid="key-protection-note">
          {PROTECTION_NOTES[protection]}
        </p>
      )}
    </div>
  );
}

/** A save the keyring answers at once takes a few ms, so this long means a window is open. */
const KEYRING_NOTE_DELAY_MS = 600;

/** Linux only: GNOME can ask for a keyring password, and the save waits for the answer. */
function useWaitingForKeyring(saving: boolean): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!saving || window.electronAPI?.getPlatform?.() !== "linux") return;
    const timer = setTimeout(() => setSlow(true), KEYRING_NOTE_DELAY_MS);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [saving]);
  return saving && slow;
}

type KeyProtection = "none" | "protected" | "obfuscated" | "plain";

/**
 * Linux only: a session with no keyring password encrypts keys with
 * Chromium's fixed fallback key, and one with no keyring at all leaves them in
 * a plain file. The field says so, and how to fix the first.
 */
const PROTECTION_NOTES: Partial<Record<KeyProtection, string>> = {
  obfuscated:
    "This PC has no keyring password, so the key is only lightly protected. To protect it, restart PrivateTranscribe, choose a password when asked for a new keyring, then enter the key again.",
  plain:
    "This PC has no keyring, so the key is saved unencrypted in PrivateTranscribe's settings folder.",
};

/** Asks the main process how the saved keys are kept, once a save has settled. */
function useKeyProtection(hasKey: boolean, apiKey: string): KeyProtection | null {
  const [answer, setAnswer] = useState<{ forKey: string; value: KeyProtection } | null>(null);
  useEffect(() => {
    const ask = window.electronAPI?.getKeyProtection;
    if (!hasKey || !ask) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      ask()
        .then((value) => {
          if (!cancelled) setAnswer({ forKey: apiKey, value });
        })
        .catch(() => {});
    }, 800);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [hasKey, apiKey]);
  return hasKey && answer?.forKey === apiKey ? answer.value : null;
}
