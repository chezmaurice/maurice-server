# Realtime dictation — development branch

Not deployed. EU authentication and both models were verified on 2026-12-17.
A synthetic French sentence streamed at speech pace produced its first text in
1.65 seconds and completed 0.3 seconds after the last audio packet. The sentence
was transcribed correctly, including Maurice and Bruxelles. This is a synthetic
trial, not a microphone trial on a device. File fallback also returned HTTP 200.

When a Mistral key is configured, it is the default dictation provider. Explicit
`MAURICE_DICTATION_ENGINE=local|scaleway|off` overrides remain respected; `mistral`
forces Mistral. There is no automatic cross-provider retry on a Mistral failure.

`GET /api/dictation` advertises `realtime: true` only for an available Mistral
engine covered by the member's consent. The provider consent inventory includes
Mistral's dictation use. Authentication, member consent, a budget check for the
maximum session, and a single active stream per member gate the WebSocket.

`/api/dictation/live` accepts 16 kHz mono signed little-endian PCM16 binary frames
(maximum 32,000 bytes per frame), followed by the text frame `end`. Wait for the
server's JSON `ready` event before audio. `text` events contain the cumulative
transcript; `done` contains the complete transcript. `error` terminates the stream.
Sessions last at most ten minutes plus a bounded finalization timeout. Audio and
text are neither stored nor logged; submitted audio duration is metered even if
the session disconnects. The app keeps its temporary recording for same-provider
file fallback, deleting it when transcription finishes.

Upstream: `api.eu.mistral.ai`, model `voxtral-mini-transcribe-realtime-3`, 960 ms
configured streaming delay. This is not a measured end-to-end latency. The
configured EU list price is $0.008/min × 1.1, converted using the meter's existing
EUR/USD reference. Older apps use the same provider's file transcription endpoint
with `voxtral-mini-transcribe-3` at $0.0035/min × 1.1.

Before rollout: validate the key and both models on the EU endpoint, compare a
French dictation with proper names, test stop/restart and network loss on an
actual device, and update the system garden documentation once the change ships.
