# Live dictation

The words while a member speaks, for the apps that offer it. The member chooses
it: the Apple app asks how they want to dictate at the first tap on a
microphone, and streams only for the "live" way. The system documentation
(`docs/maurice/maurice-chat.md`, `maurice-server.md`) says what ships where.

## When it is offered

`GET /api/dictation` answers `realtime: true` when the household has a Mistral
key, the member's AI consent covers Mistral, and neither
`MAURICE_DICTATION_ENGINE=off` nor `MAURICE_DICTATION_LIVE=off` is set. The
consent inventory then lists Mistral for dictation.

## The stream

`/api/dictation/live` is a WebSocket behind the same sign-in, consent and
budget checks as the clip route, one stream per member, ten minutes at most.

- Wait for the server's JSON `ready` event before sending audio.
- Send mono signed little-endian PCM16 at 16 kHz in binary frames of at most
  32,000 bytes, then the text frame `end`.
- `text` events carry the transcript so far; `done` the complete one; `error`
  ends the stream.

Upstream is Mistral's European endpoint (`api.eu.mistral.ai`), model
`voxtral-mini-transcribe-realtime-3`. Audio and text are neither stored nor
logged; the seconds sent are metered even when the session drops. One
`[dictation-live]` log line per session gives durations and why it ended.

## Two passes

The live text is a preview: a model that writes as it hears punctuates at
every pause. The app records the clip as well and sends it whole to
`POST /api/dictation` at the stop; that text is the one that stays. The clip is
heard by the household's own engine: whisper.cpp at home, Mistral for a
household that thinks with a Mistral model, Scaleway otherwise.
