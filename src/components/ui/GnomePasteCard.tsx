import { useState } from "react";
import { ClipboardPaste } from "lucide-react";
import PermissionCard from "./PermissionCard";
import type { GnomePasteState } from "../../types/electron";

interface GnomePasteCardProps {
  state: GnomePasteState | undefined;
  /** Reads the state again once GNOME's window is answered. */
  onChange: () => void;
}

/**
 * GNOME Wayland lets an app paste into other apps only after the user allows
 * it in GNOME's "Remote Desktop" window. That window opens with its switch
 * off, so the card says what to do before the button opens it.
 */
export default function GnomePasteCard({ state, onChange }: GnomePasteCardProps) {
  const [asking, setAsking] = useState(false);
  const allowed = state?.allowed === true;

  return (
    <div className="space-y-1.5" data-testid="gnome-paste-card">
      <PermissionCard
        icon={ClipboardPaste}
        title="Paste into other apps"
        description={
          allowed
            ? "GNOME lets PrivateTranscribe paste your text where you are typing."
            : "Without it, your text is copied and you press Ctrl+V yourself."
        }
        granted={allowed}
        buttonText={asking ? "Waiting for GNOME" : state?.declined ? "Ask again" : "Allow"}
        onRequest={async () => {
          if (asking) return;
          setAsking(true);
          try {
            await window.electronAPI?.gnomePasteAllow?.();
          } finally {
            setAsking(false);
            onChange();
          }
        }}
      />
      {!allowed && (
        <p
          className="px-1 text-xs text-muted-foreground leading-relaxed"
          data-testid="gnome-paste-note"
        >
          {state?.declined
            ? "GNOME's window was cancelled, so dictated text is copied for you to paste. "
            : ""}
          GNOME asks once, in a window called Remote Desktop. Switch on Allow Remote Interaction,
          then press Share. PrivateTranscribe uses it only to press paste after you dictate.
        </p>
      )}
    </div>
  );
}
