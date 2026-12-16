import { useState, useCallback, useEffect, useRef } from "react";
import type { PasteToolsResult } from "../types/electron";
import { classifyMicrophoneError, type MicrophoneStatus } from "../utils/microphoneSetup";

export interface UsePermissionsReturn {
  // State
  /**
   * Allow pressed and a microphone is there to use. Never true on a PC with
   * no microphone, whatever was allowed.
   */
  micPermissionGranted: boolean;
  /** What happened the last time the microphone was opened. */
  micStatus: MicrophoneStatus;
  /**
   * The in-app consent the main process enforces. Until it is true, every
   * capture request from any window is refused.
   */
  micAccessAllowed: boolean;
  accessibilityPermissionGranted: boolean;
  micPermissionError: string | null;
  pasteToolsInfo: PasteToolsResult | null;
  isCheckingPasteTools: boolean;

  requestMicPermission: () => Promise<void>;
  testAccessibilityPermission: () => Promise<void>;
  checkPasteToolsAvailability: () => Promise<PasteToolsResult | null>;
  openMicPrivacySettings: () => Promise<void>;
  openSoundInputSettings: () => Promise<void>;
  openAccessibilitySettings: () => Promise<void>;
  setMicPermissionGranted: (granted: boolean) => void;
  setAccessibilityPermissionGranted: (granted: boolean) => void;
}

export interface UsePermissionsProps {
  showAlertDialog: (dialog: { title: string; description?: string }) => void;
}

const stopTracks = (stream?: MediaStream) => {
  try {
    stream?.getTracks?.().forEach((track) => track.stop());
  } catch {
    // ignore track cleanup errors
  }
};

const getPlatformSettingsPath = (): string => {
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent.toLowerCase();
    if (ua.includes("win")) return "Settings → Privacy → Microphone";
    if (ua.includes("linux")) return "your system sound settings";
  }
  return "System Settings → Sound → Input";
};

const getPlatformPrivacyPath = (): string => {
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent.toLowerCase();
    if (ua.includes("win")) return "Settings → Privacy & security → Microphone";
    if (ua.includes("linux")) return "your system privacy settings";
  }
  return "System Settings → Privacy & Security → Microphone";
};

const getPlatform = (): "darwin" | "win32" | "linux" => {
  if (typeof window !== "undefined" && window.electronAPI?.getPlatform) {
    const platform = window.electronAPI.getPlatform();
    if (platform === "darwin" || platform === "win32" || platform === "linux") {
      return platform;
    }
  }
  // Fallback to user agent detection
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent.toLowerCase();
    if (ua.includes("mac")) return "darwin";
    if (ua.includes("win")) return "win32";
    if (ua.includes("linux")) return "linux";
  }
  return "darwin"; // Default fallback
};

const NO_MICROPHONE_MESSAGE =
  "No microphone found. Dictation needs one; transcribing files works without. Plug one in and it shows up here.";

const MIC_DIALOG_TITLES: Record<"blocked" | "failed", string> = {
  blocked: "Microphone blocked",
  failed: "Microphone could not start",
};

/** False only when the PC reports no audio input; an unreadable list is not proof of none. */
const hasAudioInput = async (): Promise<boolean> => {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.some((device) => device.kind === "audioinput");
  } catch {
    return true;
  }
};

const describeMicError = (error: unknown): string => {
  if (!error || typeof error !== "object") {
    return "Microphone access failed. Please try again.";
  }

  const err = error as { name?: string; message?: string };
  const name = err.name || "";
  const message = (err.message || "").toLowerCase();
  const settingsPath = getPlatformSettingsPath();
  const privacyPath = getPlatformPrivacyPath();

  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return NO_MICROPHONE_MESSAGE;
  }

  if (name === "NotAllowedError" || name === "SecurityError") {
    // The app's own consent is recorded before this request runs, so a refusal
    // here comes from the operating system.
    if (getPlatform() === "win32") {
      return `Windows is blocking the microphone for desktop apps. Open ${privacyPath} and turn on "Let desktop apps access your microphone".`;
    }
    return `Permission was denied. Open ${privacyPath} and allow PrivateTranscribe.`;
  }

  if (name === "NotReadableError" || name === "AbortError") {
    return `Could not start the selected microphone. Choose an input device in ${settingsPath}, then rerun the test.`;
  }

  if (message.includes("no audio input") || message.includes("not available")) {
    return `No active audio input was found. Pick a microphone in ${settingsPath}.`;
  }

  return `Microphone access failed: ${err.message || "Unknown error"}. Select a different input device and try again.`;
};

export const usePermissions = (
  showAlertDialog?: UsePermissionsProps["showAlertDialog"],
  options: {
    checkPasteToolsOnMount?: boolean;
    /**
     * Open the microphone once on mount when Allow was pressed earlier, so a
     * blocked or missing microphone shows instead of a stale "Granted". Off
     * where merely visiting a page should not switch the microphone on.
     */
    verifyMicOnMount?: boolean;
  } = {}
): UsePermissionsReturn => {
  const { checkPasteToolsOnMount = true, verifyMicOnMount = false } = options;
  const [micPermissionGranted, setMicPermissionGranted] = useState(false);
  const [micAccessAllowed, setMicAccessAllowedState] = useState(false);
  const [micStatus, setMicStatusState] = useState<MicrophoneStatus>("unknown");
  const [micPermissionError, setMicPermissionError] = useState<string | null>(null);
  // Read by the devicechange listener, which outlives any one render.
  const micAccessAllowedRef = useRef(false);
  const micStatusRef = useRef<MicrophoneStatus>("unknown");
  // A probe that finishes after a newer one started must not overwrite it.
  const probeIdRef = useRef(0);
  const setMicAccessAllowed = useCallback((allowed: boolean) => {
    micAccessAllowedRef.current = allowed;
    setMicAccessAllowedState(allowed);
  }, []);
  const setMicStatus = useCallback((status: MicrophoneStatus) => {
    micStatusRef.current = status;
    setMicStatusState(status);
  }, []);
  const [accessibilityPermissionGranted, setAccessibilityPermissionGranted] = useState(false);
  const [pasteToolsInfo, setPasteToolsInfo] = useState<PasteToolsResult | null>(null);
  const [isCheckingPasteTools, setIsCheckingPasteTools] = useState(false);

  const openSystemSettings = useCallback(
    async (
      settingType: "microphone" | "sound" | "accessibility",
      apiMethod: () => Promise<{ success: boolean; error?: string } | undefined> | undefined
    ) => {
      const titles = {
        microphone: "Microphone Settings",
        sound: "Sound Settings",
        accessibility: "Accessibility Settings",
      };
      try {
        const result = await apiMethod?.();
        if (result && !result.success && result.error) {
          showAlertDialog?.({ title: titles[settingType], description: result.error });
        }
      } catch (error) {
        console.error(`Failed to open ${settingType} settings:`, error);
        showAlertDialog?.({
          title: titles[settingType],
          description: `Unable to open ${settingType} settings. Please open your system settings manually.`,
        });
      }
    },
    [showAlertDialog]
  );

  const openMicPrivacySettings = useCallback(
    () => openSystemSettings("microphone", window.electronAPI?.openMicrophoneSettings),
    [openSystemSettings]
  );

  const openSoundInputSettings = useCallback(
    () => openSystemSettings("sound", window.electronAPI?.openSoundInputSettings),
    [openSystemSettings]
  );

  const openAccessibilitySettings = useCallback(
    () => openSystemSettings("accessibility", window.electronAPI?.openAccessibilitySettings),
    [openSystemSettings]
  );

  const markNoMicrophone = useCallback(() => {
    probeIdRef.current += 1;
    setMicStatus("no-device");
    setMicPermissionGranted(false);
    setMicPermissionError(NO_MICROPHONE_MESSAGE);
  }, [setMicStatus]);

  /**
   * Open the microphone once and close it again. Only after Allow: the main
   * process refuses every capture request before that.
   */
  const probeMicrophone = useCallback(async (): Promise<{
    status: MicrophoneStatus;
    message: string | null;
  } | null> => {
    const probeId = ++probeIdRef.current;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stopTracks(stream);
      if (probeId !== probeIdRef.current) return null;
      setMicStatus("ready");
      setMicPermissionGranted(true);
      setMicPermissionError(null);
      return { status: "ready", message: null };
    } catch (err) {
      if (probeId !== probeIdRef.current) return null;
      console.error("Microphone could not be opened:", err);
      const status = classifyMicrophoneError(err);
      const message = describeMicError(err);
      setMicStatus(status);
      setMicPermissionGranted(false);
      setMicPermissionError(message);
      return { status, message };
    }
  }, [setMicStatus]);

  // Start from the answer the main process holds, so a user who allowed the
  // microphone earlier is not asked again. Allowed is not the same as working:
  // a PC with no microphone says so rather than "Granted".
  useEffect(() => {
    let cancelled = false;
    window.electronAPI
      ?.getMicrophoneAccess?.()
      .then(async (state) => {
        if (cancelled || !state) return;
        setMicAccessAllowed(state.allowed);
        if (!state.allowed) return;
        if (!(await hasAudioInput())) {
          if (!cancelled) markNoMicrophone();
          return;
        }
        if (cancelled) return;
        if (verifyMicOnMount) {
          await probeMicrophone();
        } else {
          setMicStatus("ready");
          setMicPermissionGranted(true);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [markNoMicrophone, probeMicrophone, setMicAccessAllowed, setMicStatus, verifyMicOnMount]);

  // A headset plugged in after Allow is picked up without another press, and
  // the last microphone unplugged is reported rather than left as "Granted".
  useEffect(() => {
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.addEventListener) return;
    const handleDeviceChange = async () => {
      if (!micAccessAllowedRef.current) return;
      if (!(await hasAudioInput())) {
        markNoMicrophone();
      } else if (micStatusRef.current !== "ready") {
        await probeMicrophone();
      }
    };
    mediaDevices.addEventListener("devicechange", handleDeviceChange);
    return () => mediaDevices.removeEventListener("devicechange", handleDeviceChange);
  }, [markNoMicrophone, probeMicrophone]);

  const requestMicPermission = useCallback(async () => {
    if (!navigator?.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      const message =
        "Microphone APIs are unavailable in this environment. Please restart the app.";
      setMicPermissionError(message);
      if (showAlertDialog) {
        showAlertDialog({
          title: "Microphone Unavailable",
          description: message,
        });
      } else {
        alert(message);
      }
      return;
    }

    setMicPermissionError(null);

    // Pressing Allow is the consent. Record it in the main process first; its
    // permission handler refuses every capture request until it holds it.
    if (window.electronAPI?.allowMicrophone) {
      try {
        const state = await window.electronAPI.allowMicrophone();
        setMicAccessAllowed(!!state?.allowed);
        if (!state?.allowed) {
          const message = state?.error || "PrivateTranscribe could not record your choice.";
          setMicPermissionError(message);
          return;
        }
      } catch (error) {
        console.error("Failed to record microphone consent:", error);
        setMicPermissionError("PrivateTranscribe could not record your choice. Please try again.");
        return;
      }
    }

    const result = await probeMicrophone();
    // No microphone is a state of the PC, not an error to dismiss: the line on
    // the page says it, and setup goes on.
    if (result?.message && (result.status === "blocked" || result.status === "failed")) {
      if (showAlertDialog) {
        showAlertDialog({ title: MIC_DIALOG_TITLES[result.status], description: result.message });
      } else {
        alert(result.message);
      }
    }
  }, [probeMicrophone, setMicAccessAllowed, showAlertDialog]);

  const checkPasteToolsAvailability = useCallback(async (): Promise<PasteToolsResult | null> => {
    setIsCheckingPasteTools(true);
    try {
      if (window.electronAPI?.checkPasteTools) {
        const result = await window.electronAPI.checkPasteTools();
        setPasteToolsInfo(result);

        // On Windows and Linux with tools available, auto-grant accessibility
        if (result.platform === "win32") {
          setAccessibilityPermissionGranted(true);
        } else if (result.platform === "linux" && result.available) {
          setAccessibilityPermissionGranted(true);
        }
        return result;
      }
      return null;
    } catch (error) {
      console.error("Failed to check paste tools:", error);
      return null;
    } finally {
      setIsCheckingPasteTools(false);
    }
  }, []);

  // Check paste tools on mount when the caller needs permission diagnostics immediately.
  useEffect(() => {
    if (!checkPasteToolsOnMount) return;
    checkPasteToolsAvailability();
  }, [checkPasteToolsAvailability, checkPasteToolsOnMount]);

  const testAccessibilityPermission = useCallback(async () => {
    const platform = getPlatform();

    // On macOS, actually test the accessibility permission
    if (platform === "darwin") {
      try {
        await window.electronAPI.pasteText("PrivateTranscribe accessibility test");
        setAccessibilityPermissionGranted(true);
      } catch (err) {
        console.error("Accessibility permission test failed:", err);
        if (showAlertDialog) {
          showAlertDialog({
            title: "Accessibility Permissions Needed",
            description:
              "Please grant accessibility permissions in System Settings to enable automatic text pasting.",
          });
        } else {
          alert("Accessibility permissions needed! Please grant them in System Settings.");
        }
      }
      return;
    }

    // On Windows, PowerShell SendKeys is always available
    if (platform === "win32") {
      setAccessibilityPermissionGranted(true);
      if (showAlertDialog) {
        showAlertDialog({
          title: "Ready to Go!",
          description:
            "Windows doesn't require special permissions for automatic pasting. You're all set!",
        });
      }
      return;
    }

    // On Linux, check if paste tools are available
    if (platform === "linux") {
      const result = await checkPasteToolsAvailability();

      if (result?.available) {
        setAccessibilityPermissionGranted(true);
        if (showAlertDialog) {
          const method = result.method || "xdotool";
          const methodLabel =
            result.isWayland && method === "xdotool" ? `${method} (XWayland apps)` : method;
          showAlertDialog({
            title: "Ready to Go!",
            description: `Automatic pasting is available using ${methodLabel}. You're all set!`,
          });
        }
      } else {
        // Don't block, but inform the user
        const isWayland = result?.isWayland;
        const xwaylandAvailable = result?.xwaylandAvailable;
        const recommendedTool = result?.recommendedInstall;
        const installCmd =
          recommendedTool === "wtype"
            ? "sudo dnf install wtype  # Fedora\nsudo apt install wtype  # Debian/Ubuntu"
            : "sudo apt install xdotool  # Debian/Ubuntu/Mint\nsudo dnf install xdotool  # Fedora";

        if (showAlertDialog) {
          if (isWayland && !xwaylandAvailable && !recommendedTool) {
            showAlertDialog({
              title: "Clipboard Mode on Wayland",
              description:
                "Automatic pasting isn't available on this Wayland session. PrivateTranscribe will copy text to your clipboard and you can paste with Ctrl+V.",
            });
          } else {
            const waylandNote = isWayland
              ? recommendedTool === "wtype"
                ? "\n\nNote: For XWayland apps, xdotool also works."
                : "\n\nNote: Automatic pasting works for XWayland apps only."
              : "";
            showAlertDialog({
              title: "Optional: Install Paste Tool",
              description: `For automatic pasting, install ${recommendedTool || "xdotool"}:\n\n${installCmd}${waylandNote}\n\nWithout this, you can still use PrivateTranscribe - text will be copied to your clipboard and you can paste with Ctrl+V.`,
            });
          }
        }
        // Still allow proceeding - this is optional
        setAccessibilityPermissionGranted(true);
      }
    }
  }, [showAlertDialog, checkPasteToolsAvailability]);

  return {
    micPermissionGranted,
    micStatus,
    micAccessAllowed,
    accessibilityPermissionGranted,
    micPermissionError,
    pasteToolsInfo,
    isCheckingPasteTools,
    requestMicPermission,
    testAccessibilityPermission,
    checkPasteToolsAvailability,
    openMicPrivacySettings,
    openSoundInputSettings,
    openAccessibilitySettings,
    setMicPermissionGranted,
    setAccessibilityPermissionGranted,
  };
};
