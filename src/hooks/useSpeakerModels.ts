import { useCallback, useEffect, useState } from "react";

/** The models that tell voices apart: whether they are here, and their download. */
export function useSpeakerModels() {
  const [ready, setReady] = useState<boolean | null>(null);
  const [percentage, setPercentage] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const status = await window.electronAPI?.checkDiarizationModelStatus?.().catch(() => null);
    setReady(Boolean(status?.ready));
  }, []);

  useEffect(() => {
    void refresh();
    const stop = window.electronAPI?.onDiarizationDownloadProgress?.(
      (_event: unknown, data: { type?: string; percentage?: number }) => {
        if (data?.type === "progress") setPercentage(Math.round(Number(data.percentage) || 0));
      }
    );
    return () => {
      if (typeof stop === "function") stop();
    };
  }, [refresh]);

  const download = useCallback(async () => {
    setError(null);
    setPercentage(0);
    try {
      const result = await window.electronAPI?.downloadDiarizationModels?.();
      if (result && result.success === false) setError(result.error || "The download failed.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The download failed.");
    } finally {
      setPercentage(null);
      await refresh();
    }
  }, [refresh]);

  return { ready, percentage, error, download };
}
