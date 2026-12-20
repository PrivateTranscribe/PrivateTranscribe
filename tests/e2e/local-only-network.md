# Does local dictation touch the network?

`local-only-network.measure.ts` answers that by watching, not by reading the code. It starts the real app, dictates one sentence on local Whisper and one on NVIDIA Parakeet, and records every network connection the app's whole process tree holds from launch to quit. That covers the main process, Chromium's helpers and the transcription engines. The privatetranscribe.com/proof page shows its results.

## Run it

Windows only: the watcher reads `netstat`.

```powershell
git clone https://github.com/PrivateTranscribe/PrivateTranscribe
cd PrivateTranscribe
npm ci
npm run download:whisper-cpp
npx playwright test --config playwright-measure.config.ts tests/e2e/local-only-network.measure.ts
```

Before the first run, download the Whisper **Base** model and **Parakeet** once in any copy of PrivateTranscribe. The test reads them from `%USERPROFILE%\.cache\PrivateTranscribe` and downloads nothing itself.

No microphone, clipboard or Wi-Fi switch is involved. Chromium's fake capture device plays `tests/fixtures/dictation/banana.wav` ("I put the banana in my backpack yesterday."). The app runs on a throwaway profile, never in front of your windows, and the text goes to History only.

## What it does

1. **Starts the watcher first.** A separate Node process (`fixtures/connection-sampler.cjs`) tracks every process under the test runner, so it sees the app from its first instant. It reads the connection table back to back, about every 30 to 40 ms, at high priority so a busy engine cannot starve it. Windows reuses process ids, so each process is tracked by its id plus its start time (`fixtures/process-tree.cjs`); otherwise an unrelated program could inherit a place in the tree.
2. **Starts the app** through the e2e fixture. Analytics are denied, API keys are blank, AI cleanup is off.
3. **Waits 15 seconds**, as anyone does between opening the app and speaking.
4. **Dictates** for 8 seconds, then waits for the text to land in History.
5. **Checks the engine** in the app log, so a silent fall-back from Parakeet to Whisper can never pass as a Parakeet result.
6. **Runs a positive control.** The app fetches `https://example.com/` twice, once from its main process and once through Chromium's network process. The control fails unless the watcher sees both connections. Without it, "no connections" could just mean a broken filter.

A run **passes** when the dictation window has no connection to any address outside the PC, the text arrived, and no gap between two looks reached 250 ms. Loopback (`127.0.0.0/8`, `::1`) is the PC talking to itself: Whisper runs as a second program that the app reaches on `127.0.0.1`.

Each run writes a record to `test-results/local-only-network/`: `whisper.json`, `parakeet.json` and `control.json`. The records behind privatetranscribe.com/proof are kept in `local-only-network-results/<version>/run-<n>/`, one folder per run of the published batch, failed runs included, with other programs' short-lived connections reduced to a count. A record holds two windows. **dictation** runs from the first press to the text in History. **session** runs from launch to quit and lists every outside connection, including ones that have nothing to do with dictation.

## What you will see in the session window

No connection of the app's own. Up to 0.28.3 the Dashboard asked `updates.privatetranscribe.com` at startup for the newest version number of the optional GPU engine (`binaries/latest-cuda.json`), so the records in `local-only-network-results/` up to that version show one. Now only the GPU engine card in General settings asks, at most once an hour while it is open (`src/helpers/gpuBinaryManager.js`), and this test never opens it. `gpu-manifest-request.spec.ts` checks that. An installed copy also checks the same server for app updates. This test runs from source, where the updater is off.

## Dictating with no network

`offline-dictation.measure.ts` checks the other half of the proof page: that the Wi-Fi-off steps work. Turning off Wi-Fi would cut off the whole PC, so it blocks only the app. Chromium gets `--proxy-server=http://127.0.0.1:9`, and the main process gets the same dead proxy through `HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY` with `NODE_USE_ENV_PROXY=1`. Loopback stays open for Whisper's local server. The spec first proves that both `net.fetch` and Node's `fetch` fail, then checks that the Dashboard shows. Then it dictates once on Whisper and once on Parakeet and saves pictures of the Dashboard, the Dictation page and History to `test-results/offline-dictation/`.

```powershell
npx playwright test --config playwright-measure.config.ts tests/e2e/offline-dictation.measure.ts
```

## Limits

- **It samples rather than intercepts.** A connection opened and closed between two looks would be missed. Every record states the median, p95 and largest gap, so the size of that hole is published, not assumed.
- **netstat shows no destination for UDP.** The record lists every UDP socket the tree holds that is bound beyond loopback, since such a socket could send anywhere. In the published 0.28.2 batch, no dictation window held one. One control run showed one, opened by the example.com fetch.
- **DNS lookups** go through the Windows DNS service, which is not part of the app's tree. A lookup alone sends a host name, not audio, and any connection that followed would show up.
- **A process that lives shorter than one process-table read** (about 400 ms) cannot be named. Its outside connections are listed as `unattributedExternal` and not counted against the app. On a busy PC that list can hold other programs' connections.
- **One PC, a few runs.** The published batch is five runs in a row on one PC. It is evidence for that machine and that version, which is why the script is here to rerun.

The conclusive test needs no script: turn off Wi-Fi, dictate with a local model, and see the text arrive. A per-app firewall rule is weaker than it looks, because local Whisper runs as a separate program (`whisper-server`) that a rule naming only `PrivateTranscribe.exe` does not cover.
