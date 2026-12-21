/**
 * Opens the microphone for a call and sends what it hears to the main process.
 * Runs in a hidden window while a call is recorded; see helpers/callMic.js.
 */

import { buildMicrophoneConstraints, isMissingMicrophoneError } from "./utils/audioDeviceUtils";

const SAMPLE_RATE = 16000;
const RETRY_MS = 3000;
const CHOICE_KEYS = ["preferBuiltInMic", "selectedMicDeviceId"];

let attempt = 0;
let closeCurrent = () => {};

/**
 * The microphone the user picked for dictation, else the one Windows uses. The
 * built-in one that dictation prefers on a laptop is across the desk from the
 * headset the user wears in a call.
 */
async function microphoneConstraints(): Promise<MediaStreamConstraints> {
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter(
    (device) => device.kind === "audioinput"
  );
  const picked = localStorage.getItem("preferBuiltInMic") === "false";
  const { audio } = buildMicrophoneConstraints(devices, {
    preferBuiltInMic: false,
    selectedMicDeviceId: (picked && localStorage.getItem("selectedMicDeviceId")) || "",
  });
  // Automatic gain can turn the Windows microphone level up and down, and the
  // others in the call would hear that. Quiet speech is raised later instead.
  return { audio: { ...(audio as MediaTrackConstraints), autoGainControl: false } };
}

function problemCode(error: unknown) {
  if (isMissingMicrophoneError(error)) return "missing";
  return (error as { name?: string } | null)?.name === "NotAllowedError" ? "blocked" : "failed";
}

async function open() {
  closeCurrent();
  const mine = ++attempt;
  let stream: MediaStream | null = null;
  let context: AudioContext | null = null;
  const close = () => {
    stream?.getTracks().forEach((track) => track.stop());
    void context?.close().catch(() => {});
    closeCurrent = () => {};
  };

  try {
    stream = await navigator.mediaDevices.getUserMedia(await microphoneConstraints());
    context = new AudioContext({ sampleRate: SAMPLE_RATE });
    await context.audioWorklet.addModule(new URL("call-mic-worklet.js", location.href).href);
    if (mine !== attempt) return close();

    closeCurrent = close;
    const node = new AudioWorkletNode(context, "call-mic", { numberOfOutputs: 0 });
    node.port.onmessage = ({ data }) => window.electronAPI.sendCallMicChunk(data);
    context.createMediaStreamSource(stream).connect(node);
    stream.getAudioTracks()[0].addEventListener("ended", () => {
      if (mine === attempt) void open();
    });
    await context.resume();
  } catch (error) {
    close();
    if (mine !== attempt) return;
    window.electronAPI.reportCallMicProblem(problemCode(error));
    setTimeout(() => {
      if (mine === attempt) void open();
    }, RETRY_MS);
  }
}

// Somebody picked another microphone in Settings during the call.
window.addEventListener("storage", ({ key }) => {
  if (key && CHOICE_KEYS.includes(key)) void open();
});

void open();
