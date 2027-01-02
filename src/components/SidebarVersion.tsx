import { useEffect, useState } from "react";
import { useUpdater } from "../hooks/useUpdater";
import { Button } from "./ui/button";

// Long enough to read, short enough that it never stands as an old answer.
const UP_TO_DATE_MS = 10_000;

interface SidebarVersionProps {
  version: string;
  /** Names a development or unpacked copy; empty for the installed app. */
  buildLabel: string;
}

/**
 * The version in the sidebar footer, and the update check beside it. The answer
 * replaces the button's own words; an update shows in the notice above, so the
 * button steps aside for it. Copies that do not update themselves (Linux, a
 * copy built from source, an unpacked one) show the version alone.
 */
export default function SidebarVersion({ version, buildLabel }: SidebarVersionProps) {
  const { status, isChecking, isDownloading, isInstalling, checkForUpdates } = useUpdater();
  const [officialBuild, setOfficialBuild] = useState(false);
  const [answer, setAnswer] = useState<"none" | "upToDate" | "failed">("none");

  useEffect(() => {
    window.electronAPI
      ?.isOfficialBuild?.()
      .then(setOfficialBuild)
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (answer !== "upToDate") return;
    const timer = setTimeout(() => setAnswer("none"), UP_TO_DATE_MS);
    return () => clearTimeout(timer);
  }, [answer]);

  const hasUpdate =
    status.updateAvailable || status.updateDownloaded || isDownloading || isInstalling;
  const canCheck = officialBuild && status.automaticUpdatesAvailable === true && !hasUpdate;

  const handleCheck = async () => {
    if (isChecking) return;
    setAnswer("none");
    try {
      const result = await checkForUpdates({ quiet: true });
      setAnswer(result?.updateAvailable ? "none" : "upToDate");
    } catch {
      setAnswer("failed");
    }
  };

  let label = "Check for updates";
  if (isChecking) label = "Checking...";
  else if (answer === "upToDate") label = "You're up to date";
  else if (answer === "failed") label = "Couldn't check. Try again";

  return (
    <div className="flex items-center justify-between">
      <p className="m-0 flex items-center gap-1 text-[10px] text-(--color-foreground-muted)">
        <span>v{version}</span>
        {canCheck && (
          <>
            <span aria-hidden="true">·</span>
            {/* aria-disabled, not disabled: a disabled button drops keyboard focus. */}
            <Button
              type="button"
              variant="link"
              onClick={handleCheck}
              aria-disabled={isChecking}
              className="h-5 rounded-[4px] px-1 text-[11px]"
            >
              {label}
            </Button>
          </>
        )}
      </p>
      <span role="status" className="sr-only">
        {canCheck && (isChecking || answer !== "none") ? label : ""}
      </span>
      {buildLabel && <span className="text-[9px] text-muted-foreground">{buildLabel}</span>}
    </div>
  );
}
