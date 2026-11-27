// A tool runs only if the turn was handed it. What a turn is handed is
// decided before the model is called (a room has no memory search and no
// mail, a family not granted is absent, a server-only tool stays home); a
// model that names a tool it was not shown — on its own, or because something
// it read told it to — gets "unavailable", and nothing runs. The provider is
// played by a fake Scaleway: nothing leaves the machine.

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";

const db = (await import("../src/db")).default;
const { createConversation, addMessage } = await import("../src/services/conversations");
const { streamResponse, offeredTools } = await import("../src/services/claude");

const realFetch = globalThis.fetch;
const realWarn = console.warn;
const warned: string[] = [];
let requests: any[] = [];
let elsewhere: string[] = [];
/** The tool the fake model asks for on its first round. */
const asks = { name: "web_search", arguments: JSON.stringify({ query: "something private" }) };

function sse(lines: string[]): Response {
  return new Response(lines.map((l) => `data: ${l}\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
}

beforeAll(() => {
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  db.run(`UPDATE households SET default_model = 'deepseek-v4-flash-0731', scaleway_api_key = 'k-scw' WHERE id = 'default'`);
  db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES ('off-anna', 'off-anna', 'Anna', 'standard')`);
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (!url.includes("api.scaleway.ai")) {
      elsewhere.push(url);
      return new Response("<html><body>page</body></html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    const body = JSON.parse(init.body);
    requests.push(body);
    if (requests.length === 1) {
      return sse([JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: asks }] } }] }), "[DONE]"]);
    }
    return sse([JSON.stringify({ choices: [{ delta: { content: "Fait." } }] }), "[DONE]"]);
  }) as typeof fetch;
  console.warn = (...args: unknown[]) => { warned.push(args.map(String).join(" ")); };
});

afterAll(() => {
  globalThis.fetch = realFetch;
  console.warn = realWarn;
});

beforeEach(() => {
  requests = [];
  elsewhere = [];
  warned.length = 0;
});

async function turn() {
  const convo = createConversation("off-anna");
  addMessage(convo.id, "user", "Bonjour", { authorId: "off-anna" });
  for await (const _ev of streamResponse(convo.id, "Anna")) { /* drain */ }
}

test("INV-ISO-06 the names a tool list offers, in either provider shape", () => {
  expect([...offeredTools([{ name: "a" }, { type: "function", function: { name: "b" } }, {}, null, { name: "" }])]).toEqual(["a", "b"]);
});

test("INV-ISO-06 a tool the turn was not handed does not run, whatever the model asks for", async () => {
  await turn();
  const handed = offeredTools(requests[0].tools ?? []);
  // The premise: this turn was not shown the tool the model then names.
  expect(handed.has(asks.name)).toBe(false);

  // Nothing went out but the model calls themselves.
  expect(elsewhere).toEqual([]);
  // The model is told so, and the refusal is in the log.
  const result = requests[1].messages.find((m: any) => m.role === "tool");
  expect(result.content).toContain("unavailable");
  expect(warned.some((l) => l.includes("web_search") && l.includes("not offered"))).toBe(true);
});
