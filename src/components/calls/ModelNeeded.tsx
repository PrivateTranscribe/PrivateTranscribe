import { Download } from "lucide-react";
import type { CallPlan } from "../../types/electron";
import { useModelDownload } from "../../hooks/useModelDownload";
import { callModel } from "../../utils/callTranscripts";
import { Button } from "../ui/button";
import { DownloadProgressBar } from "../ui/DownloadProgressBar";
import { InfoBox } from "../ui/InfoBox";

/** Names the model a call needs and downloads it. */
export function ModelNeeded({
  plan,
  language,
  onReady,
}: {
  plan: CallPlan;
  /** Null when the model has to find the language. */
  language: string | null;
  onReady: () => void;
}) {
  const { name, size } = callModel(plan);
  const download = useModelDownload({ modelType: plan.engine, onDownloadComplete: onReady });

  if (download.isDownloadingModel(plan.model)) {
    return (
      <div className="rounded-md border border-border-subtle">
        <DownloadProgressBar
          modelName={name}
          progress={download.downloadProgress}
          isInstalling={download.isInstalling}
        />
        <div className="flex justify-end p-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={download.isCancelling}
            onClick={() => void download.cancelDownload()}
          >
            Cancel download
          </Button>
        </div>
      </div>
    );
  }

  return (
    <InfoBox variant="warning" className="flex items-center justify-between gap-4">
      <p className="text-sm text-foreground">
        {language ? `Calls in ${language} need` : "Auto-detect needs"} the {name} model. It is not
        on this PC yet.
      </p>
      <Button
        variant="outline"
        size="sm"
        disabled={download.isDownloading}
        onClick={() => void download.downloadModel(plan.model)}
      >
        <Download size={14} />
        Download{size && ` (${size})`}
      </Button>
    </InfoBox>
  );
}
