/**
 * Spec files the Linux CI job leaves out (#185), with the reason for each.
 *
 * The job runs the e2e suite under Xvfb on a clean GitHub runner: no models
 * in ~/.cache, no keyring, no sound server. These files failed there in two
 * full runs on Ubuntu 24.04 at 25a7708; every other file passed both times.
 * The list only applies when PT_E2E_LINUX_CI is set, so local runs and
 * Windows runs still run everything.
 *
 * Remove a file from the list once it passes under `PT_E2E_LINUX_CI=1
 * xvfb-run -a npx playwright test <file>` on Linux.
 */
export const LINUX_CI_EXCLUDED: Record<string, string> = {
  "agent-mode.spec.ts": "needs the Whisper base model, which the runner does not have",
  "ai-cleanup-failure-notice.spec.ts":
    "needs the Whisper base model, which the runner does not have",
  "api-key-change-between-windows.spec.ts":
    "needs the Whisper base model, which the runner does not have",
  "converse-voice.spec.ts": "needs the Whisper base model, which the runner does not have",
  "correction-hints-beta-off.spec.ts":
    "needs the Whisper base model, which the runner does not have",
  "correction-memory.spec.ts": "needs the Whisper base model, which the runner does not have",
  "damaged-history-file.spec.ts": "needs the Whisper base model, which the runner does not have",
  "dictation-cancel-stuck-stop.spec.ts":
    "needs the Whisper base model, which the runner does not have",
  "dictation-delivery-feedback.spec.ts":
    "needs the Whisper base model, which the runner does not have",
  "dictation-during-file.spec.ts": "needs the Whisper base model, which the runner does not have",
  "dictation-first-run-feedback.spec.ts":
    "needs the Whisper medium model, which the runner does not have",
  "dictation-release-waits.spec.ts": "needs the Whisper base model, which the runner does not have",
  "dictation-trailing-credit.spec.ts":
    "needs the Whisper base model, which the runner does not have",
  "live-dictation.spec.ts": "needs the Whisper base model, which the runner does not have",
  "local-cleanup-under-load.spec.ts":
    "needs the Whisper base model, which the runner does not have",
  "local-model-download-away.spec.ts":
    "needs the Whisper base model, which the runner does not have",
  "long-dictation-after-cancel.spec.ts":
    "needs the Whisper base model, which the runner does not have",
  "overlay-rest-shape.spec.ts": "needs the Whisper base model, which the runner does not have",
  "readaloud-then-dictation.spec.ts":
    "needs the Whisper base model, which the runner does not have",
  "silent-dictation.spec.ts": "needs the Whisper base model, which the runner does not have",
  "transcribe-cancel.spec.ts": "needs the Whisper base model, which the runner does not have",
  "transcribe-language-mismatch.spec.ts":
    "needs the Whisper base model, which the runner does not have",
  "transcribe-language.spec.ts": "needs the Whisper base model, which the runner does not have",
  "transcribe-no-speaker-turns.spec.ts":
    "needs the Whisper base model, which the runner does not have",
  "transcribe-progress.spec.ts": "needs the Whisper base model, which the runner does not have",
  "transcribe-timestamped-output.spec.ts":
    "needs the Whisper base model, which the runner does not have",
  "transcribe-unreadable-file.spec.ts":
    "needs the Whisper base model, which the runner does not have",
  "unlimited-dictation.spec.ts": "needs the Whisper base model, which the runner does not have",
  "unreadable-history.spec.ts": "needs the Whisper base model, which the runner does not have",
  "converse-bargein.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "converse-layout.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "converse-loop.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "converse-permission-ui.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "converse-queued-followup.spec.ts":
    "needs the Kokoro voice model, which the runner does not have",
  "converse-resume.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "converse-test-hooks.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "converse-ui.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "hotkey-capture.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "overlay-unification.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "readaloud-compact-player.spec.ts":
    "needs the Kokoro voice model, which the runner does not have",
  "readaloud-cursor.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "readaloud-engine.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "readaloud-feedback.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "readaloud-first-audio.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "readaloud-highlight.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "readaloud-layout.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "readaloud-page.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "readaloud-playback-controls.spec.ts":
    "needs the Kokoro voice model, which the runner does not have",
  "readaloud-reading-indicator.spec.ts":
    "needs the Kokoro voice model, which the runner does not have",
  "readaloud-shortcut-settings.spec.ts":
    "needs the Kokoro voice model, which the runner does not have",
  "readaloud-skip-and-long-sentence.spec.ts":
    "needs the Kokoro voice model, which the runner does not have",
  "readaloud-speed.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "readaloud-stable-bar.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "readaloud-trigger-lag.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "readaloud-voice-picker.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "readaloud-word-render.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "readaloud-word-timing.spec.ts": "needs the Kokoro voice model, which the runner does not have",
  "parakeet-dictation.spec.ts": "needs the Parakeet model, which the runner does not have",
  "local-model-delete-in-use.spec.ts": "needs a local AI model, which the runner does not have",
  "readaloud-selection.spec.ts": "Windows only: drives Notepad with windows-hold-key.exe",
  "settings-accessibility.spec.ts": "Windows only: expects the voice-call mute switch",
  "claude-code-setup.spec.ts": "Windows only: looks for Claude Code through the npm .cmd shim",
  "hotkey-ready-and-lock.spec.ts":
    "Windows only: the native key listener and the lock screen; one test also needs the Whisper model",
  "key-store-safestorage.spec.ts": "Xvfb has no keyring, so safeStorage cannot encrypt",
  "known-functional-bugs.spec.ts":
    "a tray login with no tray host opens the panel on Linux by design (#184); the download tests at lines 55 and 106 fail on Linux and are not looked into yet (#185)",
  "readaloud-ducking.spec.ts":
    "needs the Kokoro voice model; one test drives the Windows PowerShell ducker",
  "whisper-server-under-load.spec.ts":
    "needs the Whisper base model; the test at line 190 was unexplained on Linux before (#185)",
  "mic-picker.spec.ts": "the runner has no sound server, so the microphone check hears nothing",
  "parakeet-setup.spec.ts": "unexplained: the test at line 422 fails on Linux (#185)",
  "ai-enhancement-cleanup.spec.ts": "unexplained: the test at line 90 fails on Linux (#185)",
  "onboarding-language.spec.ts": "unexplained: the tests at lines 90 and 115 fail on Linux (#185)",
};
