/* global AudioWorkletProcessor, registerProcessor */

// Copied to dist as it is: an audio worklet is loaded by address, not bundled.
// Turns the microphone into 16-bit pieces of a tenth of a second.
const PIECE_SAMPLES = 1600;

class CallMicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.piece = new Int16Array(PIECE_SAMPLES);
    this.filled = 0;
  }

  process([input]) {
    const samples = input[0];
    if (!samples) return true;
    for (const sample of samples) {
      const limited = Math.max(-1, Math.min(1, sample));
      this.piece[this.filled++] = Math.round(limited * 32767);
      if (this.filled === PIECE_SAMPLES) {
        this.port.postMessage(this.piece.buffer, [this.piece.buffer]);
        this.piece = new Int16Array(PIECE_SAMPLES);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor("call-mic", CallMicProcessor);
