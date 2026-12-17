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
  private timer: ReturnType<typeof setTimeout>;
  constructor(private peer: Peer, private user: string) {
    active.add(user);
    this.upstream = new WebSocket(`wss://api.eu.mistral.ai/v1/audio/transcriptions/realtime?model=${LIVE_MODEL}`, {
      headers: { Authorization: `Bearer ${getHouseholdConfig().mistralApiKey}` },
    });
    this.timer = setTimeout(() => this.fail(), 15_000);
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
          this.ready = true;
          clearTimeout(this.timer);
          this.timer = setTimeout(() => this.fail(), (MAX_SECONDS + 15) * 1000);
          this.peer.send(JSON.stringify({ type: "ready" }));
        } else if (e.type === "transcription.text.delta") {
          this.text += e.text ?? "";
          this.peer.send(JSON.stringify({ type: "text", text: this.text }));
        } else if (e.type === "transcription.done") {
          this.peer.send(JSON.stringify({ type: "done", text: e.text ?? this.text }));
          this.close(); this.peer.close(1000);
        } else if (e.type === "error") this.fail();
      } catch { this.fail(); }
    };
    this.upstream.onerror = () => this.fail();
    this.upstream.onclose = () => { if (!this.closed) this.fail(); };
  }
  message(message: string | Buffer) {
    if (this.closed) return;
    if (!this.ready || this.ended || !aiAllowed(this.user, "mistral")) return this.fail();
    if (typeof message === "string") {
      if (message !== "end") return this.fail();
      this.ended = true;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.fail(), 15_000);
      this.upstream.send(JSON.stringify({ type: "input_audio.end" }));
      return;
    }
    if (message.length > 32_000 || message.length % 2 || this.bytes + message.length > MAX_SECONDS * 32_000
        || this.upstream.bufferedAmount > 320_000) return this.fail();
    this.bytes += message.length;
    this.upstream.send(JSON.stringify({ type: "input_audio.append", audio: message.toString("base64") }));
  }
  private fail() {
    if (this.closed) return;
    this.peer.send(JSON.stringify({ type: "error" }));
    this.close(); this.peer.close(1011, "Transcription unavailable");
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    active.delete(this.user);
    this.upstream.close();
    const cost = this.bytes / 32000 / 60 * RATE;
    if (this.bytes) recordSpend({ provider: "mistral", model: LIVE_MODEL, rounds: 1,
      input: 0, output: 0, cache_read: 0, cache_write: 0, cost, cost_uncached: cost }, this.user, null, "dictation");
  }
}
