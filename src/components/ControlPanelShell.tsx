import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { Button } from "./ui/button";
import { Download, RefreshCw, Loader2 } from "lucide-react";
import AppSidebar, { PageId } from "./AppSidebar";
import TitleBar from "./TitleBar";
import { ConfirmDialog, AlertDialog } from "./ui/dialog";
import { useDialogs } from "../hooks/useDialogs";
import { useToast } from "./ui/Toast";
import HistoryRecoveryNotice from "./HistoryRecoveryNotice";
import {
  RETIRED_MODEL_NOTICES_KEY,
  describeRetiredModelMove,
  takeRetiredModelMoves,
} from "../utils/retiredModelNotice";
import { LOCAL_STORAGE_CHANGE_EVENT, useLocalStorage } from "../hooks/useLocalStorage";
import { useUpdater } from "../hooks/useUpdater";
import { trackAnalyticsEvent } from "../utils/analytics";
import { useBetaFeaturesEnabled } from "../utils/betaFeatures";
import { OFFER_CALLS_KEY } from "../utils/callTranscripts";
import { resolveExperimentalPage, useExperimentalFeatures } from "../utils/experimentalFeatures";

import DashboardPage from "./pages/DashboardPage";
import HistoryPage from "./pages/HistoryPage";
import CallsPage from "./pages/CallsPage";
import TranscribePage from "./pages/TranscribePage";
import DictionaryPage from "./pages/DictionaryPage";
import ReadAloudPage from "./pages/ReadAloudPage";
import AIEnhancementPage from "./pages/AIEnhancementPage";
import ConversePage from "./pages/ConversePage";
import ActionEnginePage from "./pages/ActionEnginePage";
import DictationPage from "./pages/DictationPage";
import SettingsPageWrapper from "./pages/SettingsPageWrapper";
import type { SettingsSectionType } from "./SettingsPage";

import { AnalyticsConsentModal } from "./AnalyticsConsentModal";
import { describeEngineFallback, GPU_ENGINE_ON_CPU_NOTICE } from "../utils/gpuSetupMessages";

export default function ControlPanelShell() {
  const [requestedPage, setActivePage] = useState<PageId>("home");
  const [experimentalFeaturesEnabled] = useExperimentalFeatures();
  // Resolved at render, so a stale saved or requested id never mounts a hidden page.
  const activePage = resolveExperimentalPage(requestedPage, experimentalFeaturesEnabled);
  const contentRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (activePage !== requestedPage) setActivePage(activePage);
  }, [activePage, requestedPage]);

  useLayoutEffect(() => {
    contentRef.current?.scrollTo({ top: 0 });
  }, [activePage]);
  const [settingsTabRequest, setSettingsTabRequest] = useState<{
    section?: SettingsSectionType;
    requestId: number;
  }>({ requestId: 0 });
  const [showConsentModal, setShowConsentModal] = useState(false);
  const { toast } = useToast();
  const { confirmDialog, alertDialog, showConfirmDialog, hideConfirmDialog, hideAlertDialog } =
    useDialogs();
  const {
    status: updateStatus,
    info: updateInfo,
    downloadProgress,
    isDownloading,
    isInstalling,
    downloadUpdate,
    installUpdate,
    error: updateError,
  } = useUpdater();

  useEffect(() => {
    const requestedPage = localStorage.getItem("controlPanelInitialPage");
    if (!requestedPage) {
      return;
    }

    const validPages: PageId[] = [
      "home",
      "history",
      "calls",
      "transcribe",
      "dictation",
      "dictionary",
      "read-aloud",
      "ai-enhancement",
      "converse",
      "correction-memory",
      "action-engine",
      "settings",
    ];

    if (validPages.includes(requestedPage as PageId)) {
      setActivePage(requestedPage as PageId);
    }

    localStorage.removeItem("controlPanelInitialPage");
  }, []);

  useEffect(() => {
    return window.electronAPI?.onControlPanelNavigate?.((destination) => {
      const requestedPage = destination.page;
      setActivePage(requestedPage);
      if (destination.settingsTab) {
        setSettingsTabRequest((current) => ({
          section: destination.settingsTab,
          requestId: current.requestId + 1,
        }));
      }
    });
  }, []);

  // With Beta off, nothing about calls runs: no offers, and no recording.
  const [betaFeaturesEnabled] = useBetaFeaturesEnabled();
  const [offerCalls] = useLocalStorage(OFFER_CALLS_KEY, true);
  useEffect(() => {
    void window.electronAPI?.callSetOffers?.(betaFeaturesEnabled && offerCalls);
  }, [betaFeaturesEnabled, offerCalls]);
  useEffect(() => {
    if (!betaFeaturesEnabled) void window.electronAPI?.callStop?.();
  }, [betaFeaturesEnabled]);

  useEffect(() => {
    window.electronAPI?.analyticsNeedsConsent?.().then((needs: boolean) => {
      if (needs) setShowConsentModal(true);
    });
  }, []);

  useEffect(() => {
    if (activePage === "settings") {
      void trackAnalyticsEvent("settings_opened");
    }
  }, [activePage]);

  useEffect(() => {
    if (updateStatus.updateDownloaded && !isDownloading) {
      toast({
        title: "Update Ready",
        description: 'Choose "Restart and install" at the bottom of the sidebar to apply it.',
        variant: "success",
      });
    }
  }, [updateStatus.updateDownloaded, isDownloading, toast]);

  useEffect(() => {
    if (updateError) {
      toast({
        title: "Update Error",
        description: "Failed to update. Please try again later.",
        variant: "destructive",
      });
    }
  }, [updateError, toast]);

  // A saved model its provider shut down was moved, at startup or while the
  // app ran. Users pay with their own key, so say so once, and only while the
  // window is on screen: it starts minimised or in the tray, and a toast shown
  // there times out unseen.
  useEffect(() => {
    const showMoves = async () => {
      const shown = await window.electronAPI?.isControlPanelShown?.().catch(() => false);
      if (!shown) return;
      for (const move of takeRetiredModelMoves(localStorage)) {
        toast({ ...describeRetiredModelMove(move), duration: 15000 });
      }
    };
    const onChange = (event: Event) => {
      const key =
        event instanceof StorageEvent
          ? event.key
          : (event as CustomEvent<{ key?: string }>).detail?.key;
      if (key === RETIRED_MODEL_NOTICES_KEY) void showMoves();
    };
    void showMoves();
    window.addEventListener("storage", onChange);
    window.addEventListener(LOCAL_STORAGE_CHANGE_EVENT, onChange);
    const stopShown = window.electronAPI?.onControlPanelShown?.(() => void showMoves());
    return () => {
      window.removeEventListener("storage", onChange);
      window.removeEventListener(LOCAL_STORAGE_CHANGE_EVENT, onChange);
      stopShown?.();
    };
  }, [toast]);

  // GPU→CPU transcription fallback: mirror the overlay notification so the
  // state change is visible from the control panel too.
  useEffect(() => {
    const unsubscribe = window.electronAPI?.onWhisperEngineFallbackChanged?.(
      (_event: unknown, data: { active?: boolean; recovered?: boolean; kind?: string }) => {
        if (data?.active) {
          // A Windows block or a failed signature check is permanent until the
          // user acts, so it must not promise an automatic retry.
          const { title, description } = describeEngineFallback(data.kind);
          toast({
            title,
            description,
            variant: "destructive",
            duration: 10000,
          });
        } else if (data?.recovered) {
          toast({
            title: "GPU transcription restored",
            description: "The graphics card is back in use for dictation.",
            variant: "success",
            duration: 5000,
          });
        } else if (data?.gpuEngineOnCpu) {
          toast({ ...GPU_ENGINE_ON_CPU_NOTICE, duration: 10000 });
        }
      }
    );
    return () => unsubscribe?.();
  }, [toast]);

  const handleUpdateClick = async () => {
    if (updateStatus.updateDownloaded) {
      showConfirmDialog({
        title: "Install Update",
        description:
          "The update will be installed and the app will restart. Make sure you've saved any work.",
        onConfirm: async () => {
          try {
            await installUpdate();
          } catch (error) {
            toast({
              title: "Install Failed",
              description: "Failed to install update. Please try again.",
              variant: "destructive",
            });
          }
        },
      });
    } else if (updateStatus.updateAvailable && !isDownloading) {
      try {
        await downloadUpdate();
      } catch (error) {
        toast({
          title: "Download Failed",
          description: "Failed to download update. Please try again.",
          variant: "destructive",
        });
      }
    }
  };

  // The update notice lives in the sidebar footer beside the version marker,
  // so "which build am I running" and "a newer build exists" read as one thing
  // instead of putting a loud button next to the brand in the title bar.
  const renderUpdateNotice = () => {
    const hasUpdate =
      updateStatus.updateAvailable ||
      updateStatus.updateDownloaded ||
      isDownloading ||
      isInstalling;
    if (updateStatus.isDevelopment || !hasUpdate) {
      return null;
    }

    const isReady = updateStatus.updateDownloaded;
    const percent = Math.round(downloadProgress);

    let label = "Update available";
    if (isInstalling) label = "Restarting to install";
    else if (isDownloading) label = `Downloading ${percent}%`;
    else if (isReady) label = "Update ready to install";

    return (
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "8px",
          padding: "10px",
          borderRadius: "8px",
          border: `1px solid ${isReady ? "rgba(112,255,186,0.25)" : "var(--color-border)"}`,
          backgroundColor: isReady ? "rgba(112,255,186,0.06)" : "var(--color-surface-2)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
          <span
            style={{
              width: "6px",
              height: "6px",
              borderRadius: "999px",
              flexShrink: 0,
              backgroundColor: isReady ? "var(--color-primary)" : "var(--color-foreground-muted)",
            }}
          />
          <span
            style={{
              fontSize: "11px",
              fontWeight: 600,
              color: isReady ? "var(--color-primary)" : "var(--color-foreground-muted)",
            }}
          >
            {label}
          </span>
          {updateInfo?.version && (
            <span
              style={{
                marginLeft: "auto",
                fontSize: "10px",
                fontFamily: "'JetBrains Mono', monospace",
                color: "var(--color-foreground-faint)",
              }}
            >
              v{updateInfo.version}
            </span>
          )}
        </div>

        {isDownloading && (
          <div
            style={{
              height: "3px",
              width: "100%",
              borderRadius: "999px",
              overflow: "hidden",
              backgroundColor: "var(--color-surface-raised)",
            }}
          >
            <div
              style={{
                height: "100%",
                width: `${Math.min(100, Math.max(0, percent))}%`,
                borderRadius: "999px",
                backgroundColor: "var(--color-primary)",
                transition: "width 200ms ease",
              }}
            />
          </div>
        )}

        {!isDownloading && !isInstalling && (
          <Button
            variant={isReady ? "default" : "outline"}
            size="sm"
            onClick={handleUpdateClick}
            className="w-full h-7 gap-1.5 text-[11px]"
          >
            {isReady ? <RefreshCw size={13} /> : <Download size={13} />}
            <span>{isReady ? "Restart and install" : "Download update"}</span>
          </Button>
        )}

        {isInstalling && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "6px",
              fontSize: "11px",
              color: "var(--color-foreground-faint)",
            }}
          >
            <Loader2 size={12} className="animate-spin" />
            <span>The app will reopen on its own</span>
          </div>
        )}
      </div>
    );
  };

  const renderPage = () => {
    switch (activePage) {
      case "home":
        return <DashboardPage onNavigate={setActivePage} />;
      case "history":
        return <HistoryPage />;
      case "calls":
        return <CallsPage />;
      case "transcribe":
        return <TranscribePage onOpenModelSettings={() => setActivePage("dictation")} />;
      case "dictation":
        return <DictationPage />;
      case "dictionary":
        return <DictionaryPage />;
      case "read-aloud":
        return <ReadAloudPage />;
      case "ai-enhancement":
        return <AIEnhancementPage />;
      case "converse":
        return <ConversePage />;
      case "correction-memory":
        return <DictionaryPage showCorrections />;
      case "action-engine":
        return <ActionEnginePage />;
      case "settings":
        return (
          <SettingsPageWrapper
            requestedSection={settingsTabRequest.section}
            requestId={settingsTabRequest.requestId}
            onNavigate={(page) => setActivePage(page as PageId)}
          />
        );
      default:
        return <DashboardPage onNavigate={setActivePage} />;
    }
  };

  return (
    <div
      style={{ display: "flex", flexDirection: "column", height: "100vh" }}
      className="bg-background"
    >
      <ConfirmDialog
        open={confirmDialog.open}
        onOpenChange={hideConfirmDialog}
        title={confirmDialog.title}
        description={confirmDialog.description}
        onConfirm={confirmDialog.onConfirm}
        variant={confirmDialog.variant}
        confirmText={confirmDialog.confirmText}
        cancelText={confirmDialog.cancelText}
      />

      <AlertDialog
        open={alertDialog.open}
        onOpenChange={hideAlertDialog}
        title={alertDialog.title}
        description={alertDialog.description}
        onOk={() => {}}
      />

      <TitleBar />

      <div style={{ display: "flex", flex: 1, overflow: "hidden" }}>
        <AppSidebar
          activePage={activePage === "correction-memory" ? "dictionary" : activePage}
          onPageChange={setActivePage}
          onOpenBetaFeatures={() => {
            setActivePage("settings");
            setSettingsTabRequest((current) => ({
              section: "beta",
              requestId: current.requestId + 1,
            }));
          }}
          updateSlot={renderUpdateNotice()}
        />

        <main ref={contentRef} style={{ flex: 1, overflowY: "auto", scrollbarGutter: "stable" }}>
          <HistoryRecoveryNotice />
          {renderPage()}
        </main>
      </div>

      {showConsentModal && <AnalyticsConsentModal onConsent={() => setShowConsentModal(false)} />}
    </div>
  );
}
