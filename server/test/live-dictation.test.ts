import { test, expect, afterEach } from "bun:test";
import { MEMBER } from "./_member";
import db from "../src/db";
import { setConsent } from "../src/services/aiConsent";
import { dictationEngine, liveDictationOffered } from "../src/services/dictation";
import { LiveDictation, liveDictationStatus } from "../src/services/liveDictation";
const Native = globalThis.WebSocket;
let upstream: Fake;
class Fake {
  onmessage: any; onerror: any; onclose: any;
  bufferedAmount = 0;
  sent: any[] = [];
  constructor(public url: string) { upstream = this; }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() {}
  event(data: object) { this.onmessage({ data: JSON.stringify(data) }); }
}
const oldKey = (db.query('SELECT mistral_api_key FROM households LIMIT 1').get() as any)?.mistral_api_key;
afterEach(() => {
  globalThis.WebSocket = Native;
  delete process.env.MAURICE_DICTATION_ENGINE;
  db.run('UPDATE households SET mistral_api_key = ?', [oldKey]);
  db.run('DELETE FROM ai_consent WHERE user_id = ?', [MEMBER.id]);
});
function setup() {
  db.run("UPDATE households SET mistral_api_key = 'test-key'");
  setConsent(MEMBER.id, 'accepted', ['mistral']);
  globalThis.WebSocket = Fake as any;
  const messages: any[] = [];
  const session = new LiveDictation({ send: (s: string) => messages.push(JSON.parse(s)), close: () => {} }, MEMBER.id);
  return { session, messages };
}
test('a Mistral key offers the live preview without taking over the whole clip, and requires its own consent', () => {
  db.run("UPDATE households SET mistral_api_key = 'test-key'");
  expect(liveDictationOffered()).toBe(true);
  expect(dictationEngine()).not.toBe('mistral');
  process.env.MAURICE_DICTATION_ENGINE = 'mistral';
  expect(dictationEngine()).toBe('mistral');
  delete process.env.MAURICE_DICTATION_ENGINE;
  process.env.MAURICE_DICTATION_LIVE = 'off';
  expect(liveDictationOffered()).toBe(false);
  delete process.env.MAURICE_DICTATION_LIVE;
  setConsent(MEMBER.id, 'accepted', ['scaleway']);
  expect(liveDictationStatus(MEMBER.id)).toBe(403);
});
test('EU stream configures, sends PCM, accumulates deltas and finishes', () => {
  const { session, messages } = setup();
  try {
    expect(upstream.url.startsWith('wss://api.eu.mistral.ai/')).toBe(true);
    upstream.event({type:'session.created'});
    expect(upstream.sent[0].session.audio_format.sample_rate).toBe(16000);
    expect(messages).toEqual([]);
    upstream.event({type:'session.updated'});
    session.message(Buffer.alloc(3200));
    expect(upstream.sent[1].type).toBe('input_audio.append');
    upstream.event({type:'transcription.text.delta', text:'Bonjour'});
    upstream.event({type:'transcription.text.delta', text:' Maurice.'});
    expect(messages.at(-1).text).toBe('Bonjour Maurice.');
    session.message('end');
    expect(upstream.sent.at(-1).type).toBe('input_audio.end');
    upstream.event({type:'transcription.done'});
    expect(messages.at(-1)).toEqual({type:'done', text:'Bonjour Maurice.'});
  } finally { session.close(); }
});
test('early audio and oversized chunks terminate without forwarding', () => {
  for (const ready of [false, true]) {
    const { session, messages } = setup();
    try {
      if (ready) upstream.event({type:'session.updated'});
      session.message(Buffer.alloc(ready ? 32002 : 3200));
      expect(upstream.sent.length).toBe(0);
      expect(messages.at(-1).type).toBe('error');
    } finally { session.close(); }
  }
});
