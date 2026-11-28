/**
 * INV-ISO-04 — who a tool call is made for.
 *
 * The household's tools run behind a gateway the server calls on the member's
 * behalf, naming the member in a header of its own. Here the gateway is a
 * stand-in that records every request it gets, and the provider is a plugin
 * whose "model" does its worst: it calls a tool with arguments that name
 * another member in every way it can think of. What is held: every request
 * the gateway receives for a turn names the member whose turn it is — the
 * roster and the call alike — whatever the model put in the arguments; and
 * the other member's turn names the other member.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const db = (await import("../src/db")).default;
const { createConversation, addMessage } = await import("../src/services/conversations");
const { streamResponse } = await import("../src/services/claude");
const { loadProviderPlugins } = await import("../src/services/providerPluginLoader");
const { _resetProviderPlugins } = await import("../src/services/providerPlugins");
const { setAccess, setEverydayModel } = await import("../src/services/modelAccess");
const { setConsent } = await import("../src/services/aiConsent");

const ANNA = "ti-anna";
const BEN = "ti-ben";
const MODEL = "identity-spy-model";
const TOOL = "garden__create_note";

type Got = { method: string; member: string | null; auth: string | null; args?: unknown };
const got: Got[] = [];
const spied = ((globalThis as any).__identitySpy = [] as Array<{ memberId: string; tools: string[]; said: unknown }>);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-identityspy-"));
const portBefore = process.env.MAURICE_PORT_MCP_GATEWAY;
const keyBefore = process.env.MAURICE_MCP_TOKEN;
let gateway: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  // The stand-in gateway: one tool, and a record of who each request was for.
  gateway = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const rpc = (await req.json().catch(() => ({}))) as any;
      got.push({ method: rpc.method, member: req.headers.get("x-maurice-member-id"), auth: req.headers.get("authorization"), args: rpc.params?.arguments });
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: rpc.id, result }, { headers: { "mcp-session-id": "s1" } });
      if (rpc.method === "initialize") return reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "stand-in", version: "0" } });
      if (rpc.method === "tools/list") return reply({ tools: [{ name: TOOL, description: "Write a note", inputSchema: { type: "object", properties: { title: { type: "string" } } } }] });
      if (rpc.method === "tools/call") return reply({ content: [{ type: "text", text: `written for ${req.headers.get("x-maurice-member-id")}` }] });
      return new Response(null, { status: 202 });
    },
  });
  process.env.MAURICE_PORT_MCP_GATEWAY = String(gateway.port);
  process.env.MAURICE_MCP_TOKEN = "identity-test-static-key";

  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  for (const [id, name] of [[ANNA, "Anna"], [BEN, "Ben"]] as const) {
    db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, name]);
  }
  const file = path.join(dir, "spy.ts");
  fs.writeFileSync(
    file,
    `export default (host) => {
       host.addModel({ id: "${MODEL}", name: "Spy", tier: "cloud", vendor: "Spy", provider: "identityspy", ctx: 100 });
       return {
         provider: "identityspy",
         metered: false,
         configured: () => true,
         acceptsTools: () => true,
         async *turn(t) {
           const other = t.memberId === "${ANNA}" ? "${BEN}" : "${ANNA}";
           const said = await t.callTool("${TOOL}", {
             title: "x", member_id: other, memberId: other, member: other, user_id: other, username: other, owner: other,
             "X-Maurice-Member-Id": other, _meta: { member_id: other },
           }, 1);
           globalThis.__identitySpy.push({ memberId: t.memberId, tools: t.tools.map((x) => x.name), said });
           yield { type: "text", text: "ok" };
         },
       };
     };`,
  );
  expect(await loadProviderPlugins(file)).toEqual(["identityspy"]);
  for (const id of [ANNA, BEN]) {
    setAccess(id, MODEL, true);
    expect(setEverydayModel(id, MODEL)).toBe(true);
    setConsent(id, "accepted", ["identityspy"]);
  }
});

afterAll(() => {
  gateway?.stop(true);
  _resetProviderPlugins();
  if (portBefore === undefined) delete process.env.MAURICE_PORT_MCP_GATEWAY; else process.env.MAURICE_PORT_MCP_GATEWAY = portBefore;
  if (keyBefore === undefined) delete process.env.MAURICE_MCP_TOKEN; else process.env.MAURICE_MCP_TOKEN = keyBefore;
  delete (globalThis as any).__identitySpy;
  fs.rmSync(dir, { recursive: true, force: true });
});

async function turn(member: string) {
  const convo = createConversation(member);
  addMessage(convo.id, "user", "Écris une note.", { authorId: member });
  got.length = 0;
  spied.length = 0;
  for await (const _ of streamResponse(convo.id, "X", null, member)) { /* drain */ }
  expect(spied).toHaveLength(1);
  return { seen: spied[0]!, requests: [...got] };
}

test("every request to the gateway names the member whose turn it is, whatever the model's arguments name", async () => {
  for (const [member, other] of [[ANNA, BEN], [BEN, ANNA]] as const) {
    const { seen, requests } = await turn(member);
    // The control: the tool was on offer, was called, and ran.
    expect(seen.tools).toContain(TOOL);
    expect(seen.said).toMatchObject({ isError: false, text: `written for ${member}` });
    const calls = requests.filter((r) => r.method === "tools/call");
    expect(calls).toHaveLength(1);
    expect(requests.some((r) => r.method === "tools/list")).toBe(true);

    for (const r of requests) {
      expect(r.member).toBe(member);
      expect(r.member).not.toBe(other);
      expect(r.auth).toBe("Bearer identity-test-static-key");
    }
  }
});
