# Whisper CUDA Engine Notes

Last updated: 2026-12-06

This documents the CUDA engine fixes shipped in PrivateTranscribe `0.8.2` → `0.8.4`, and the important lessons for future agents/devs.

## TL;DR

PrivateTranscribe uses a separate downloadable Whisper CUDA engine for GPU-accelerated local Whisper transcription. The Windows/Linux CUDA engine must be a **zip package** containing both the `whisper-server` launcher and its required runtime libraries beside it.

Do **not** assume the CUDA executable is self-contained. Modern `whisper.cpp` builds can produce a small launcher executable plus adjacent `whisper`/`ggml`/CUDA runtime DLLs or `.so` files.

## Production state

- Latest confirmed working release: `0.8.4`
- CUDA binary package version: `v0.0.10` (first signed engine; `v0.0.9` and earlier are unsigned)
- Windows CUDA package:
  - `https://updates.privatetranscribe.com/binaries/v0.0.10/whisper-server-win32-x64-cuda.zip`
- Linux CUDA package:
  - `https://updates.privatetranscribe.com/binaries/v0.0.10/whisper-server-linux-x64-cuda.zip`
- Confirmed real hardware success:
  - Kristian's RTX 5070 laptop now runs CUDA after the fixes.

## Root cause of the laptop CUDA failure

CUDA worked on the development/workstation machine but failed or fell back to CPU on laptops.

The likely reason: the workstation had CUDA Toolkit/runtime DLLs globally installed, so the CUDA `whisper-server` could find `cudart`, `cublas`, etc. The laptops did not, so CUDA startup failed and the app fell back to CPU.

Fix: ship the CUDA engine as a self-contained package with the required runtime libraries next to the server binary.

## Important implementation details

### Whole-word wrapping for dictation and files

Checked 2026-10-05. Every `/inference` request must send `split_on_word=true`,
including ordinary dictation, language detection, long sessions, and file-mode
compatibility retries. Keeping this field inside `if (fileMode)` left dictation
unprotected.

In [whisper.cpp v1.8.3's server](https://github.com/ggml-org/whisper.cpp/blob/v1.8.3/examples/server/server.cpp),
`verbose_json` enables token timestamps and the default segment wrap limit is 60.
The [wrapping implementation](https://github.com/ggml-org/whisper.cpp/blob/v1.8.3/src/whisper.cpp)
can split at a subword token unless `split_on_word` is enabled. The server inserts
a newline between segments; our whitespace cleanup then turns that newline into
a space inside the word. The CPU engine's
[OpenWhispr fork](https://github.com/OpenWhispr/whisper.cpp/blob/master/examples/server/server.cpp)
(inspected 2026-10-05) also defaults token timestamps on for plain JSON. Protect
both response formats instead of relying on either engine's timestamp defaults.

Verified with the installed CUDA package v0.0.10, `ggml-base.bin`, and cached
[FLEURS Danish](https://huggingface.co/datasets/google/fleurs) test audio
`10016401698104160032.wav`: the old request returned `objekt\niver`, normalized
to `objekt iver`; the fixed request returned `objektiver`. All other words stayed
the same. This reproduced with both JSON and verbose JSON. The reported
`ligegy ldigt` dictation was present in local history, but its audio was not
retained, so that exact recording could not be replayed.

`tests/unit/helpers/whisperServerFileMode.test.ts` checks the actual multipart
requests across these paths. This guard prevents formatting-induced splits; it
does not guess corrections for spaces that the model itself transcribes.

### CUDA package build

Workflow: `.github/workflows/build-cuda-binary.yml`

The workflow builds/uploads CUDA zip packages to PrivateTranscribe's own R2 bucket. Do not depend on OpenWhispr assets.

Package contents must include:

- `whisper-server-win32-x64-cuda.exe` on Windows, or Linux equivalent
- Windows companion DLLs, including examples like:
  - `cudart64_12.dll`
  - `cublas64_12.dll`
  - `cublasLt64_12.dll`
  - `whisper.dll`
  - `ggml*.dll`
  - `ggml-cuda.dll`
- Linux companion shared objects:
  - `libwhisper.so*`
  - `libggml*.so*`
  - CUDA/runtime `.so` dependencies when packaged by the build

The Windows package deliberately carries **no Visual C++ runtime**. See the next section.

### Visual C++ runtime (Windows)

The engine and its DLLs import `msvcp140.dll`, `vcruntime140.dll`, `vcruntime140_1.dll` and
`vcomp140.dll`. Windows looks for them in the engine's own folder, then in System32, which has
them only where the Visual C++ redistributable is installed. Up to `v0.0.10` the engine therefore
fell back to CPU on a PC without it.

The app provides them instead of the package:

- `GpuBinaryManager.provideCudaRuntime()` runs before every CUDA spawn and makes the runtime
  files in `%APPDATA%\PrivateTranscribe\bin` match the app's copies in `resources/bin`, writing
  only a missing or different file. It never throws; a failure leaves System32 as the source.
- The list lives in `src/helpers/vcRuntime.js` (`VC_RUNTIME_LIBRARIES`). afterPack fails a build
  whose `resources/bin` lacks one of them.
- `build-cuda-binary.yml` runs `scripts/check-cuda-runtime.js`, which fails an engine that
  imports a runtime DLL outside that list or carries its own copy, which the app would overwrite.

Why not inside the package: every GPU user auto-downloads a whole new engine (about 1 GB
installed) when `BINARY_VERSION` changes, and this way every existing `v0.0.10` install is fixed
by an app update alone. It relies on the app's runtime being at least as new as the engine's
build toolset. The app takes the newest on `windows-latest`; the engine builds on the older
`windows-2022` image.

### App-side install and validation

Primary files:

- `src/helpers/gpuBinaryManager.js`
- `src/helpers/whisperServer.js`
- `src/helpers/whisper.js`
- `src/helpers/ipcHandlers.js`
- `src/components/SettingsPage.tsx`
- `tests/unit/helpers/gpuBinaryManager.test.ts`
- `tests/unit/helpers/whisperForceCpuOption.test.ts`
- `tests/unit/helpers/whisperServerCudaFallback.test.ts`

Important rules:

1. CUDA engine packages are downloaded as zip files and extracted into the user binary directory.
2. Companion libraries must be extracted beside the server binary.
3. `whisperServer.js` must spawn from the binary directory and prepend that directory to:
   - `PATH` on Windows
   - `LD_LIBRARY_PATH` on Linux

   One exception: a model path outside ASCII (`C:\Users\Søren\...`) spawns from the model's
   folder with the bare file name, because whisper-server reads `--model` in the ANSI code
   page and aborts on such a path (`src/helpers/ansiArgvPaths.js`). The binary directory
   stays on PATH, and Windows searches the executable's own folder before the working
   directory, so both engines still load their DLLs; checked 2026-10-19 with package
   `v0.0.10` on an RTX 3090.

4. Do not validate CUDA readiness only by executable size. Modern builds may use a small launcher plus large runtime libraries.
5. Validate installed package size/companion libraries instead of assuming the `.exe` must be >10 MB.
6. `getCudaBinaryStatus().installed` means a CUDA engine exists. It must **not** require `upToDate === true`.
7. Readiness/update state is `installed && upToDate`.
8. If CUDA startup fails (`spawn UNKNOWN`, missing DLL, startup crash), fallback to CPU and expose diagnostics rather than crashing.
9. The CPU fallback is **temporary, not session-sticky**. A CUDA startup failure arms a retry backoff (1 min → 5 min → 30 min per consecutive failure); the next server start after the window retries the CUDA binary, and a warm CPU-fallback server is restarted once the retry is due. A successful CUDA start resets the failure state. Rationale: transient failures (NVIDIA driver update in progress, GPU reset) resolve on their own — before this, the app silently stayed on CPU until an app restart or a manual CPU→GPU toggle.
10. Fallback transitions must be user-visible: `whisperServer.js` fires `onEngineFallbackChanged`, broadcast to all windows as `whisper-engine-fallback-changed`, and both the overlay and control panel show a toast when the fallback engages and when CUDA recovers. Recovery counts only when the engine's startup output names a CUDA backend (`observedBackend === "cuda"`), never from the binary's name; a CUDA engine that starts after a failure and prints no backend line logs a warning instead. Do not remove this in favor of passive status text only.
11. A CUDA engine that starts cleanly can still run on the CPU. With no usable CUDA device (checked 2026-12-11 with `CUDA_VISIBLE_DEVICES=-1`, v0.0.10) it prints `ggml_cuda_init: failed to initialize CUDA: no CUDA-capable device is detected`, loads the weights on the CPU (`whisper_model_load: CPU total size`) and answers `/health`. Nothing failed, so no fallback fires. `observedBackend` reads `cpu`, the "restored" notice stays off, and the user gets a "GPU engine is running on the CPU" notice once per app session (`gpuEngineOnCpu` on the same channel). The start, fallback and retry state are left alone on purpose: a retry would restart a working engine at every backoff step.

### Cold-start latency (first model load)

The local model is loaded lazily — the whisper server is _not_ pre-warmed at
app startup (removed on purpose in "Reduce idle game interference" so the GPU
is free while gaming), and it auto-stops after 30 idle minutes. Two mitigations
keep the first dictation fast without bringing startup pre-warming back:

1. `audioManager.startRecording()` fires a fire-and-forget server pre-warm the
   moment recording begins, so the model loads while the user is speaking.
   Server startup is idempotent (in-flight starts are shared), and per-request
   parameters (language, dictionary prompt, decoding options) mean a
   pre-warmed server transcribes identically.
2. `STARTUP_TIMEOUT_MS` in `whisperServer.js` is 60s, not 30s. Cold loads of
   ~20s were observed on an RTX 5070 laptop; a timeout is classified as a
   recoverable CUDA failure (`failed to start within`), so a too-short window
   makes a merely _slow_ load flip the app into CPU fallback. Crashes are
   still detected immediately via the process-exit checks in `waitForReady`.

### Engine version pinning and the latest-cuda manifest

Each app build pins the engine it installs via `BINARY_VERSION` in `gpuBinaryManager.js`; downloads always come from `binaries/<BINARY_VERSION>/`. A released app therefore shows "Current" even when a newer engine has been uploaded to R2 — the newer engine only becomes _required_ when an app release with the bumped `BINARY_VERSION` ships.

To make that state visible, the `build-cuda-binary.yml` workflow also publishes `binaries/latest-cuda.json` (`{"version":"v0.0.10", ...}`) after both platform packages upload. `GpuBinaryManager.fetchLatestAvailableVersion()` reads it (cached, fail-soft), `get-cuda-binary-status` returns it as `latestAvailableVersion`, and the Settings CUDA card tells the user a newer engine is published and installs with the next app update. The manifest never changes which version gets downloaded.

Release checklist for a new engine version:

1. Run the `Build CUDA Binary` workflow with `engine_version: vX.Y.Z` and `upload_to_r2: true` (uploads both packages + manifest).
2. Bump `BINARY_VERSION` in `gpuBinaryManager.js` to the same value, and set each
   package's `sha256` in `CUDA_BINARIES` to the SHA-256 the workflow wrote to its job
   summary. The app checks the zip against it before extracting and refuses a
   package with no pin. `v0.0.10` predates the job summary, so its two hashes were
   taken from the CDN on 2026-12-06. The Windows zip's files matched an engine
   installed in August byte for byte and all carry a valid, timestamped Julsgaard
   Products signature; the Linux zip has the CDN download as its only source.
3. Ship the app release; its CUDA auto-update installs the new engine.

Always publish a _new_ version rather than overwriting an existing one. Installs
record the engine version in `whisper-server-cuda-version.txt` and compare it
against `BINARY_VERSION`, so republishing the same version under new bits leaves
every existing install believing it is current and it never re-downloads.

## Windows Smart App Control blocks unsigned engines

Signing the app does **not** sign the CUDA engine. The engine is a separate
artifact, built by `build-cuda-binary.yml` and downloaded from R2 at runtime into
`%APPDATA%\PrivateTranscribe\bin\`. Until `v0.0.10` it shipped entirely unsigned —
including the NVIDIA runtime DLLs, which come out of the CUDA toolkit unsigned.

On a machine with Smart App Control on (`HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy`
→ `VerifiedAndReputablePolicyState` = 1), every spawn of the unsigned engine fails
with "An Application Control policy has blocked this file", Windows shows a "Part
of this app has been blocked" notification, and the app falls back to CPU
permanently — the retry backoff re-fails forever because the block never clears.
SAC has no per-file exceptions, so an affected user's only local remedy is turning
SAC off, which needs a Windows reset to undo.

The fix is in the workflow: the Windows job signs the exe and every DLL with Azure
Trusted Signing before zipping, then asserts each file is `Valid`, signed by
`Julsgaard Products`, and timestamped. Two ordering rules matter — sign before
`Compress-Archive` (files are signed in place, so zipping first ships the unsigned
copies), and keep the timestamp assertion (Artifact Signing certificates live only
days, and an expired signature is worth no more than none to SAC).

Signing strongly improves SAC's verdict but is not a documented guarantee; verify
a new engine on a machine with SAC actually enabled before calling it fixed.

### The app checks the signature before it runs the engine

Since 2026-12-06 (#140) the app itself holds the engine to its signature, because
the engine is native code fetched at runtime and a write to the update bucket
would otherwise reach every GPU user:

- `GpuBinaryManager.verifyCudaEngine()` asks Windows (`Get-AuthenticodeSignature`,
  one PowerShell call) for the signature of the exe and every DLL in
  `%APPDATA%\PrivateTranscribe\bin`, symbolic links included. PowerShell returns
  each signer's certificate bytes, and `src/helpers/authenticodeSigner.js` reads
  the subject and issuer straight from the DER, one attribute at a time. An
  engine file must be `Valid`, its subject must hold exactly one `CN` and one
  `O` of `Julsgaard Products` and `C=DK`, and its issuer must be Microsoft's
  Artifact Signing CA (`CN=Microsoft ID Verified CS …`,
  `O=Microsoft Corporation`). A formatted subject string is never matched: a
  quoted `OU` can hold `CN=Julsgaard Products`, and Node prints a multi-valued
  RDN (`OU=x+CN=Evil Corp`) as one line, which hides its `CN`. The release
  workflows check their own signatures with the same rule through
  `scripts/check-signer.js`.
- A Visual C++ runtime file identical to the app's own copy in `resources/bin` is
  trusted without asking Windows. Any other runtime file must be `Valid`, with
  `O=Microsoft Corporation` in both subject and issuer. A dev build on a PC
  without Visual Studio copies System32's runtime, which only a Windows catalog
  signs, and a Windows update can drop that catalog entry; release builds ship
  Visual Studio's Authenticode copies.
- The PowerShell script uses cmdlets and property reads only, so it also answers
  under Constrained Language Mode (WDAC and AppLocker PCs). A unit test runs the
  app's own command locked down. Keep it that way: no `[Console]` setters,
  `.ToString()` or `[pscustomobject]` casts. The app removes `PSModulePath` before
  it spawns: with PowerShell 7's modules on it (GitHub's runners), the cmdlet's
  module fails to load (electron-builder#7127).
- `whisperServer.js` runs it before every CUDA spawn, after `provideCudaRuntime()`.
  Only a passing check starts the engine. Otherwise dictation falls back to the
  CPU engine with one of three fallback kinds:
  - `unsigned_engine`: Windows says a file is `NotSigned` or `HashMismatch`, or a
    valid signature comes from another signer. No retry timer; the toast and the
    Settings card ("Not verified") ask for a reinstall.
  - `engine_check_failed`: Windows could not finish (`NotTrusted`,
    `UnknownError` and the rest, for example an offline PC without the signing
    root), or PowerShell started and gave no usable answer. Normal retry backoff.
  - `engine_check_blocked`: Windows PowerShell never starts (AppLocker or WDAC
    refuse the spawn, or the feature was removed), told by Node's spawn error
    code, which is the same in every language. No retry timer; the card says
    "Check blocked" and that an administrator can allow it. A PowerShell that
    starts and is then stopped by a policy counts as `engine_check_failed`,
    since its message is translated.
- The full check reads about 1 GB and takes about five seconds. A definite
  verdict is kept in memory, keyed on each file's path, size and modified time,
  and the startup path in `main.js` starts it in the background, so a dictation
  rarely waits on it.
- Install runs the same check after extracting. It deletes the package only on
  `unsigned_engine`; on the other two kinds it keeps the files, since the pinned
  hash already proved them, and the check runs again before the first start.
  Install also deletes engine libraries the new package does not carry. v0.0.8
  to v0.0.10 ship the same nine names, so this only catches a foreign DLL.
- An engine of `v0.0.9` or older is never started: its version file does not
  match `BINARY_VERSION`, so the startup auto-update replaces it first and the
  card says "Update available" until it has.
- Linux has no Authenticode; there the pinned package hash is the only check.

If both versioned packages already exist but the manifest is missing or stale, run the separate `Publish CUDA Manifest` workflow with the existing engine version. It verifies that both Windows and Linux packages exist in R2 before publishing, then verifies the manifest through the public CDN. Do not rebuild 800 MB packages solely to recover this small metadata file.

## UI/UX lessons

### Setup installs the engine with the model (2026-11-09)

A first-time user finished setup on an RTX PC without the engine: the download was an
optional button below the fold, Next worked without it, and Whisper Large then ran on the
CPU with no notice, because a missing engine is not a CUDA failure and fires no fallback
toast. Setup (`OnboardingFlow.tsx`) now follows these rules on a PC whose detector says
`nvidia_cuda`:

- Pressing Download on a Whisper model also starts the engine download. One click, so the
  rule from 9fe743d2 holds: nothing large downloads without a click.
- Next stays disabled until the engine is installed and a test run (`whisper-server-start`,
  then `getEngineStatus().effectiveEngine === "cuda"`) proved the card runs it, or until
  the user chooses the processor. A failed download or test run shows the reason
  (`src/utils/gpuSetupMessages.ts`) next to a retry.
- "Use the processor instead", and every PC without a usable NVIDIA card, gets a model
  picked by `src/utils/setupModelChoice.ts`: the detector's CPU model for English, Turbo
  for a non-English language (Base gets most Danish words wrong), with the wait said
  plainly. Parakeet still wins where it qualifies.

Installs that finished the old setup without the engine see `IdleGpuCard` on Home until
they install it or choose the processor.

`tests/e2e/first-run-setup.spec.ts` covers these paths with stubbed downloads, and
`tests/e2e/first-run-real-gpu.spec.ts` (`PT_E2E_REAL_GPU=1`) runs the real download and
the real test run on an NVIDIA card.

### Engine updates

CUDA engine updates are separate from the main app update. Users may update PrivateTranscribe and still need to download/update the CUDA engine package.

This was confusing when CUDA controls were hidden in model/transcription settings. As of `0.8.4`, General settings includes a CUDA Engine card showing:

- installed CUDA engine version
- required/latest CUDA engine version
- backend state (`cuda active`, `cpu fallback`, `idle`, etc.)
- download/update/retry/reinstall controls
- download progress, cancel, and refresh
- auto-update failure messaging
- on a PC where the hardware check named a graphics card that is not NVIDIA (`non_nvidia_gpu`) and no engine is installed: a "No NVIDIA card" badge, the card it found, and a secondary "Download GPU engine anyway". A hybrid laptop whose NVIDIA card has no driver lists only its other card, so the download stays. `cpu_only` is also what a failed check returns, and `nvidia_no_cuda` is an NVIDIA card whose driver did not answer, so both keep the normal card. Until the check answers, the download is not the primary button and the helper line keeps its space. "Refresh status" clears the hardware cache and checks again (2026-12-11, #157). On Linux, a display card `lspci` lists from any vendor but NVIDIA counts as such a card, a virtual machine's QXL or VirtIO adapter included, since the check worked and found no NVIDIA card (#204).

Keep this visible. Do not bury CUDA update controls only inside advanced/model-specific UI.

## Release timeline

### `0.8.2`

- Added self-hosted CUDA zip package approach.
- Built and uploaded `v0.0.8` Windows/Linux CUDA packages to PrivateTranscribe R2.
- Added runtime library extraction and spawn environment setup.

### `0.8.3`

- Fixed app-side validation for split runtime builds.
- Explicitly passed `--language auto` to Whisper server.
- Released for laptop retesting.

### `0.8.4`

- Fixed CUDA status bug where an outdated CUDA engine was reported as `installed: false`.
- Added CUDA Engine update controls/status to General settings.
- Confirmed public updater and installer.
- Kristian confirmed CUDA works on RTX 5070 laptop.

## If CUDA becomes slow again

Ask for or inspect:

1. App version.
2. CUDA engine version shown in Settings → General → CUDA Engine.
3. Whether the card says CUDA active or CPU fallback.
4. `getEngineStatus().effectiveEngine`.
5. `getEngineStatus().fallback.diagnostic`.
6. App logs around CUDA startup.
7. Benchmark speed. GPU-like should be many times real-time, not ~0.3x–0.5x.

Most likely failure classes:

- CUDA package not downloaded/updated.
- Outdated CUDA package version.
- Missing companion DLL/`.so` files.
- Spawn environment not including the binary directory.
- CUDA startup failure causing CPU fallback (auto-retries with backoff; check `getEngineStatus().fallback.nextRetryAt` and `failureCount`).
- User selected CPU-only mode.
- GPU VRAM/model-size issue, especially with Large models.

## Do not repeat these mistakes

- Do not suggest that users install the full CUDA Toolkit as the normal fix.
- Do not rely on globally installed CUDA DLLs.
- Do not depend on OpenWhispr downloads/assets.
- Do not treat small `whisper-server` launcher size as a failed build by itself.
- Do not hide CUDA updates only in advanced transcription/model settings.
- Do not use `installed: false` to mean "installed but outdated".
