/**
 * Browser fallback microphone for development outside the Even App:
 * captures the laptop/phone mic and emits 100 ms frames of 16 kHz s16le PCM,
 * the same format the G2 delivers. Speaker role is unknown here.
 */
export class BrowserMic {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private node: ScriptProcessorNode | null = null;
  private carry: number[] = [];

  constructor(private readonly onFrame: (pcm: Uint8Array) => void) {}

  async start(): Promise<boolean> {
    if (!navigator.mediaDevices?.getUserMedia) return false;
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    } catch {
      return false;
    }
    this.ctx = new AudioContext();
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.node = this.ctx.createScriptProcessor(4096, 1, 1);
    const ratio = this.ctx.sampleRate / 16_000;
    this.node.onaudioprocess = (ev) => {
      const input = ev.inputBuffer.getChannelData(0);
      for (let i = 0; i < input.length; i += ratio) this.carry.push(input[Math.floor(i)] ?? 0);
      while (this.carry.length >= 1600) {
        const chunk = this.carry.splice(0, 1600);
        const out = new Uint8Array(3200);
        const view = new DataView(out.buffer);
        chunk.forEach((s, j) => view.setInt16(j * 2, Math.max(-1, Math.min(1, s)) * 0x7fff, true));
        this.onFrame(out);
      }
    };
    src.connect(this.node);
    this.node.connect(this.ctx.destination);
    return true;
  }

  stop(): void {
    this.node?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.ctx?.close();
    this.node = null;
    this.stream = null;
    this.ctx = null;
    this.carry = [];
  }
}
