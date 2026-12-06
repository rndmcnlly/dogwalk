class PCMCollector extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Int16Array(640);
    this.offset = 0;
  }

  process(inputs) {
    const samples = inputs[0][0];
    if (!samples) return true;
    for (const sample of samples) {
      const limited = Math.max(-1, Math.min(1, sample));
      this.frame[this.offset++] = limited * (limited < 0 ? 32768 : 32767);
      if (this.offset === this.frame.length) {
        this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
        this.frame = new Int16Array(640);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor("pcm-collector", PCMCollector);
