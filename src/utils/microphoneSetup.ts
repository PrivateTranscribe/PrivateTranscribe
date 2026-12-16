import { isMissingMicrophoneError } from "./audioDeviceUtils";

/**
 * What happened the last time PrivateTranscribe opened the microphone.
 *
 * - `unknown`: not tried yet, or the user has not pressed Allow.
 * - `ready`: a microphone opened.
 * - `no-device`: the PC has no audio input at all.
 * - `blocked`: the operating system refused, e.g. Windows' privacy switch.
 * - `failed`: anything else, such as a device another app holds.
 */
export type MicrophoneStatus = "unknown" | "ready" | "no-device" | "blocked" | "failed";

export function classifyMicrophoneError(
  error: unknown
): Exclude<MicrophoneStatus, "unknown" | "ready"> {
  if (isMissingMicrophoneError(error)) return "no-device";
  const name = (error as { name?: string } | null)?.name || "";
  if (name === "NotAllowedError" || name === "SecurityError") return "blocked";
  return "failed";
}

/**
 * Whether onboarding's Permissions step may be left.
 *
 * The step asks for one thing: the user's Allow, which the main process needs
 * before any window may open the microphone. Whether a microphone then opens
 * is shown on the step, not used to hold it. A PC with no microphone still
 * transcribes files, and holding setup open does not fix Windows' privacy
 * switch.
 *
 * To hold the step while Windows blocks the microphone instead, return
 * `consentRecorded && status !== "blocked"`.
 */
export function canLeaveMicrophoneStep({
  consentRecorded,
}: {
  consentRecorded: boolean;
  status: MicrophoneStatus;
}): boolean {
  return consentRecorded;
}
