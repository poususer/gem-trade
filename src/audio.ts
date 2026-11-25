let ctx: AudioContext | undefined;
let mix: DynamicsCompressorNode;
let tap: AudioBuffer;
export function unlock() {
  if (!ctx) {
    ctx = new AudioContext();
    mix = ctx.createDynamicsCompressor();
    mix.threshold.value = -17;
    mix.ratio.value = 4;
    mix.connect(ctx.destination);
    tap = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * 0.14), ctx.sampleRate);
    const wave = tap.getChannelData(0);
    for (let i = 0; i < wave.length; i++) {
      const t = i / ctx.sampleRate;
      wave[i] =
        0.15 *
          Math.exp(-t * 80) *
          (Math.sin(t * 850) + 0.5 * Math.sin(t * 2250)) +
        0.09 * (Math.random() * 2 - 1) * Math.exp(-t * 150);
    }
  }
  void ctx.resume();
}
export function sound(type: string) {
  if (!ctx || ctx.state !== "running") return;
  const start = ctx.currentTime,
    body = ctx.createBufferSource();
  body.buffer = tap;
  body.playbackRate.value = 0.9 + Math.random() * 0.18;
  body.connect(mix);
  body.start(start);
  const pitches =
    type === "buy"
      ? [392, 493.88, 587.33]
      : type === "goal" || type === "order"
        ? [440, 554.37, 659.25, 880]
        : type === "reserve" || type === "blind"
          ? [329.6, 440]
          : type === "tap"
            ? [784]
            : [659.25, 987.77];
  pitches.forEach((f, i) => {
    for (const [ratio, amplitude, decay] of [
      [1, 0.068, 0.55],
      [2.68, 0.016, 0.19],
      [4.12, 0.007, 0.1],
    ]) {
      const at = start + i * 0.065,
        osc = ctx!.createOscillator(),
        gain = ctx!.createGain();
      osc.frequency.value = f * ratio;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(
        amplitude / (1 + 0.2 * i),
        at + 0.006,
      );
      gain.gain.exponentialRampToValueAtTime(0.0001, at + decay);
      osc.connect(gain).connect(mix);
      osc.start(at);
      osc.stop(at + decay + 0.01);
    }
  });
}

export function gemSound(color: number, phase: "lift" | "return" | "land") {
  if (!ctx || ctx.state !== "running") return;
  const pitch = [587, 740, 659, 988, 831, 440][color];
  const tones =
    phase === "land"
      ? [
          [pitch, 0.062, 0.37],
          [pitch * 2.62, 0.015, 0.15],
          [155, 0.065, 0.08],
        ]
      : [[phase === "return" ? pitch * 0.7 : pitch, 0.045, 0.14]];
  for (const [hz, volume, duration] of tones) {
    const oscillator = ctx.createOscillator(),
      gain = ctx.createGain(),
      at = ctx.currentTime;
    oscillator.frequency.value = hz;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(volume, at + 0.005);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + duration);
    oscillator.connect(gain).connect(mix);
    oscillator.start(at);
    oscillator.stop(at + duration + 0.02);
  }
}
