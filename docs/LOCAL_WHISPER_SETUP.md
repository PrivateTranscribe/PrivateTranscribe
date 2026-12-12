# Local Whisper Setup

PrivateTranscribe transcribes locally with whisper.cpp by default. With a local model, your audio stays on your PC.

## Quick Start

1. Open the **Control Panel**: click the tray icon, or right-click it and choose **Open PrivateTranscribe**
2. Open **Dictation** in the sidebar
3. Under **Speech model**, choose local transcription
4. Click **Download** on a model. Turbo is the recommended default; Base suits older or slower PCs

Clicking the overlay starts and stops dictation.

## Model Selection

| Model | Download | Notes |
|-------|----------|-------|
| Turbo | 1.6GB | **Recommended.** Best quality for most users, fast and accurate |
| Base | 142MB | Lightweight option for older or slower hardware |
| Tiny | 75MB | Smallest download, lowest quality |
| Small | 466MB | Higher accuracy than Base |
| Small EN TDRZ | 466MB | English only, with speaker turn detection for multi-speaker files |
| Medium | 1.5GB | Near-flagship accuracy |
| Large | 3GB | Highest quality, slowest |

## How It Works

PrivateTranscribe uses whisper.cpp, a high-performance C++ implementation of OpenAI's Whisper model:

1. The whisper.cpp engine is bundled with the app
2. A model is downloaded when you click **Download**, to `%USERPROFILE%\.cache\PrivateTranscribe\whisper-models\`
3. Audio is processed locally using FFmpeg (bundled with the app)

## Requirements

- **Disk Space**: 75MB to 3GB depending on model
- **No additional dependencies required** - whisper.cpp is bundled in packaged builds

## Running From Source

If you're running PrivateTranscribe from a git checkout (not a packaged app), download the whisper.cpp binary first:

```bash
npm run download:whisper-cpp
```

This puts the binary in `resources/bin/`.

## Checking dictation accuracy

The unit suite runs the bundled speech detector on local recordings and
supplies known Whisper responses. It checks which words reach the user,
including repeated numbers, quiet endings and short replies after a pause.

```sh
npm test
```

To decode the nine audio cases with a real engine, install the local Large
model and the repository's Whisper server first. The suite uses recordings
under `tests/fixtures/dictation`. It never uses the microphone or clipboard.

```sh
npm run test:accuracy:dictation
```

Set `PT_DICTATION_MODEL` to test another downloaded model. The default engine
is the bundled server. On Windows, `PT_DICTATION_CUDA_DIR` can point to an
isolated copy of the CUDA engine directory. The server may update runtime
DLLs in that directory. The tests compare words and ignore punctuation and
case. The separate English and Danish accuracy benchmark measures word error
rates over a larger set of recordings.

## Troubleshooting

### The engine does not start
1. Restart the app
2. Turn on debug logging and look for the whisper-server lines listed in [DEBUG.md](DEBUG.md)

### Transcription Fails
1. Check that Windows lets desktop apps use the microphone
2. Try a smaller model (tiny/base)
3. Check disk space for model downloads

### Slow Performance
1. Use smaller models (tiny or base)
2. Close resource-intensive apps
3. Consider using cloud mode for large files

## Privacy Comparison

| Mode  | Audio Leaves Device | Internet Required | Cost      |
|-------|---------------------|-------------------|-----------|
| Local | No                  | Only for model download | Free |
| Cloud | Yes (to the provider you choose) | Yes      | API usage |
