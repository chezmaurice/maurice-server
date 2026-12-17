import { getHouseholdConfig } from "./claude";
import { aiAllowed } from "./aiConsent";
import { verdict, recordSpend } from "./budget";
import { dictationEngine, MAX_SECONDS, vocabularyPrompt } from "./dictation";

export const LIVE_MODEL = "voxtral-mini-transcribe-realtime-3";
const RATE = 0.008 * 1.1 / 1.1537; // EUR/min, including EU regional surcharge
const active = new Set<string>();
export function liveDictationStatus(user: string): number | null {
  if (dictationEngine() !== "mistral") return 503;
  if (!aiAllowed(user, "mistral")) return 403;
  if (active.has(user)) return 409;
  if (!verdict("mistral", null, MAX_SECONDS / 60 * RATE, user).ok) return 402;
  return null;
}

type Peer = { send(data: string): unknown; close(code?: number, reason?: string): unknown };
/** One bounded PCM session. No audio or transcript is persisted or logged. */
export class LiveDictation {
  private upstream: WebSocket;
  private ready = false;
  private ended = false;
  private closed = false;
  private bytes = 0;
  private text = "";
  private why = "";
  private began = Date.now();
  private readyAt = 0;
  private frames = 0;
  private timer: ReturnType<typeof setTimeout>;
  constructor(private peer: Peer, private user: string) {
    active.add(user);
    this.upstream = new WebSocket(`wss://api.eu.mistral.ai/v1/audio/transcriptions/realtime?model=${LIVE_MODEL}`, {
      headers: { Authorization: `Bearer ${getHouseholdConfig().mistralApiKey}` },
    });
    this.timer = setTimeout(() => this.fail("upstream did not open in 15 s"), 15_000);
    this.upstream.onmessage = event => {
      try {
        const e = JSON.parse(String(event.data));
        if (e.type === "session.created") {
          this.upstream.send(JSON.stringify({ type: "session.update", session: {
            audio_format: { encoding: "pcm_s16le", sample_rate: 16000 },
            target_streaming_delay_ms: 960,
            context_bias: vocabularyPrompt().replace(/\.$/, "").split(", ").filter(Boolean),
          } }));
        } else if (e.type === "session.updated") {
          this.ready = true; this.readyAt = Date.now();
          clearTimeout(this.timer);
          this.timer = setTimeout(() => this.fail("session over its longest duration"), (MAX_SECONDS + 15) * 1000);
          this.peer.send(JSON.stringify({ type: "ready" }));
        } else if (e.type === "transcription.text.delta") {
          this.text += e.text ?? "";
          this.peer.send(JSON.stringify({ type: "text", text: this.text }));
        } else if (e.type === "transcription.done") {
          this.peer.send(JSON.stringify({ type: "done", text: e.text ?? this.text }));
          this.close(); this.peer.close(1000);
        } else if (e.type === "error") this.fail(`upstream error ${String(e.error?.code ?? e.error?.type ?? e.code ?? "")}`);
      } catch { this.fail("upstream message not understood"); }
    };
    this.upstream.onerror = () => this.fail("upstream socket error");
    this.upstream.onclose = (e) => { if (!this.closed) this.fail(`upstream closed ${e.code}`); };
  }
  message(message: string | Buffer) {
    if (this.closed) return;
    if (!this.ready) return this.fail("audio before ready");
    if (this.ended) return this.fail("audio after end");
    if (!aiAllowed(this.user, "mistral")) return this.fail("consent withdrawn");
    if (typeof message === "string") {
      if (message !== "end") return this.fail("unknown text frame");
      this.ended = true;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.fail("no final text in 15 s"), 15_000);
      this.upstream.send(JSON.stringify({ type: "input_audio.end" }));
      return;
    }
    if (message.length > 32_000) return this.fail(`frame of ${message.length} bytes, over 32000`);
    if (message.length % 2) return this.fail(`frame of odd length ${message.length}`);
    if (this.bytes + message.length > MAX_SECONDS * 32_000) return this.fail("longer than the longest session");
    if (this.upstream.bufferedAmount > 320_000) return this.fail("upstream not keeping up");
    this.bytes += message.length; this.frames++;
    this.upstream.send(JSON.stringify({ type: "input_audio.append", audio: message.toString("base64") }));
  }
  private fail(why = "?") {
    if (this.closed) return;
    this.why = why;
    this.peer.send(JSON.stringify({ type: "error" }));
    this.close(); this.peer.close(1011, "Transcription unavailable");
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    active.delete(this.user);
    this.upstream.close();
    // One line per session: timings and sizes, never the audio nor the text.
    console.log(`[dictation-live] member=${this.user} ready_ms=${this.readyAt ? this.readyAt - this.began : -1} frames=${this.frames} seconds=${(this.bytes / 32000).toFixed(1)} chars=${this.text.length} ended=${this.ended} lasted_ms=${Date.now() - this.began}${this.why ? ` failed="${this.why}"` : ""}`);
    const cost = this.bytes / 32000 / 60 * RATE;
    if (this.bytes) recordSpend({ provider: "mistral", model: LIVE_MODEL, rounds: 1,
      input: 0, output: 0, cache_read: 0, cache_write: 0, cost, cost_uncached: cost }, this.user, null, "dictation");
  }
}
