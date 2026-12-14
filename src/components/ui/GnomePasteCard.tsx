import { useState } from "react";
import { ClipboardPaste } from "lucide-react";
import PermissionCard from "./PermissionCard";
import type { GnomePasteState } from "../../types/electron";

interface GnomePasteCardProps {
  state: GnomePasteState | undefined;
  /** Reads the state again once GNOME's window is answered. */
  onChange: () => void;
}

const HOW_TO_ALLOW =
  "GNOME asks once, in a window called Remote Desktop. Switch on Allow Remote Interaction, then press Share. PrivateTranscribe uses it only to press paste after you dictate.";

/**
 * What the card says under the button. `outcome` is GNOME's last answer, if
 * the user pressed the button since the card opened.
 */
export function gnomePasteNote(state: GnomePasteState | undefined): string | null {
  if (state?.allowed) return null;
  switch (state?.outcome) {
    case "allowed":
      // GNOME said yes but gave no token to remember it by.
      return "GNOME allowed it but won't remember the answer, so dictated text is copied for you to paste.";
    case "failed":
    case "unavailable":
      return "GNOME's window didn't open, so dictated text is copied for you to paste. Try again, or restart PrivateTranscribe.";
    default:
      return state?.declined
        ? `GNOME's window was cancelled, so dictated text is copied for you to paste. ${HOW_TO_ALLOW}`
        : HOW_TO_ALLOW;
  }
}

/**
 * GNOME Wayland lets an app paste into other apps only after the user allows
 * it in GNOME's "Remote Desktop" window. That window opens with its switch
 * off, so the card says what to do before the button opens it.
 */
export default function GnomePasteCard({ state, onChange }: GnomePasteCardProps) {
  const [asking, setAsking] = useState(false);
  const [answer, setAnswer] = useState<GnomePasteState | null>(null);
  // GNOME's answer stands until a state read says pasting is allowed.
  const shown = answer && !state?.allowed ? { ...state, ...answer } : state;
  const allowed = shown?.allowed === true;
  const note = gnomePasteNote(shown);

  return (
    <div className="space-y-1.5" data-testid="gnome-paste-card">
      <PermissionCard
        icon={ClipboardPaste}
        title="Paste into other apps"
        description={
          allowed
            ? "GNOME lets PrivateTranscribe paste your text where you are typing."
            : "Without it, your text is copied and you press Shift+Insert yourself, or Ctrl+Shift+V in a terminal."
        }
        granted={allowed}
        buttonText={
          asking ? "Waiting for GNOME" : shown?.declined || shown?.outcome ? "Ask again" : "Allow"
        }
        onRequest={async () => {
          if (asking) return;
          setAsking(true);
          try {
            setAnswer((await window.electronAPI?.gnomePasteAllow?.()) ?? null);
          } finally {
            setAsking(false);
            onChange();
          }
        }}
      />
      {note && (
        <p
          className="px-1 text-xs text-muted-foreground leading-relaxed"
          data-testid="gnome-paste-note"
        >
          {note}
        </p>
      )}
    </div>
  );
}
