/**
 * How long a turn waits for a tool (services/toolWait.ts): not past its own
 * end, and not past ten seconds for a tool that asks a mail server.
 */
import { afterAll, describe, expect, test } from "bun:test";

const { MAIL_LATE_TEXT, MAIL_LEFT_ALONE_TEXT, STOPPED_TEXT, waitForTool } = await import("../src/services/toolWait");
const { executeTool } = await import("../src/services/claude");
const { newSearchLedger } = await import("../src/services/searchBudget");
const { McpSession } = await import("../src/services/mcpClient");

const never = () => new Promise<{ text: string; isError: boolean }>(() => {});
const ctx = (more: object = {}) => ({
  conversationId: "tool-wait", provider: "test", round: 0, memberId: null,
  offered: new Set(["email__search", "email__exchanges", "garden__get_note"]), ...more,
});

describe("a stopped turn", () => {
  test("stops waiting at once, whatever the tool, and the request is told", async () => {
    const stop = new AbortController();
    let told: AbortSignal | undefined;
    const mcp = { callTool: (_n: string, _i: unknown, s: AbortSignal) => { told = s; return never(); } } as any;
    const started = performance.now();
    setTimeout(() => stop.abort(), 30);
    const r = await executeTool("garden__get_note", {}, mcp, ctx({ signal: stop.signal }));
    expect(r).toEqual({ text: STOPPED_TEXT, isError: true });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(told?.aborted).toBe(true);
  });

  test("does not start a tool", async () => {
    let ran = false;
    const r = await waitForTool("garden__get_note", async () => { ran = true; return { text: "", isError: false }; }, { signal: AbortSignal.abort() });
    expect(ran).toBe(false);
    expect(r.isError).toBe(true);
  });
});

describe("a slow mailbox", () => {
  test("is given up on, and the model is told to go on without it", async () => {
    const turn = newSearchLedger();
    const r = await waitForTool("email__search", never, { turn, mailWaitMs: 20 });
    expect(r).toEqual({ text: MAIL_LATE_TEXT, isError: true });
    expect(turn.mailLate).toBe(1);
  });

  test("is not asked a third time in a turn; the store still is", async () => {
    const searches = newSearchLedger();
    let asked = 0;
    const mcp = { callTool: async (n: string) => {
      asked++;
      return { text: JSON.stringify(n === "email__search" ? { messages: [], unanswered: { proton: "did not answer in time" } } : { exchanges: [] }), isError: false };
    } } as any;
    for (let i = 0; i < 2; i++) expect((await executeTool("email__search", {}, mcp, ctx({ searches }))).isError).toBe(false);
    expect((await executeTool("email__search", {}, mcp, ctx({ searches }))).text).toBe(MAIL_LEFT_ALONE_TEXT);
    expect(asked).toBe(2);
    expect((await executeTool("email__exchanges", {}, mcp, ctx({ searches }))).isError).toBe(false);
  });

  test("an answer in time is the answer, and other tools have no such limit", async () => {
    const slow = () => new Promise<{ text: string; isError: boolean }>((r) => setTimeout(() => r({ text: "ok", isError: false }), 60));
    expect((await waitForTool("email__search", slow, { mailWaitMs: 2000 })).text).toBe("ok");
    expect((await waitForTool("garden__get_note", slow, { mailWaitMs: 5 })).text).toBe("ok");
  });
});

describe("the request behind the tool", () => {
  let closed = false;
  const server = Bun.serve({ port: 0, async fetch(req) {
    const { method, id } = (await req.json()) as any;
    if (method !== "tools/call") return Response.json({ jsonrpc: "2.0", id: id ?? null, result: {} });
    req.signal.addEventListener("abort", () => { closed = true; });
    return new Promise<Response>(() => {});
  } });
  afterAll(() => { server.stop(true); });

  test("is closed when nobody waits any more", async () => {
    const s = await McpSession.openAt({ url: `http://127.0.0.1:${server.port}/`, headers: {} });
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    await expect(s.callTool("x", {}, stop.signal)).rejects.toThrow();
    for (let i = 0; i < 50 && !closed; i++) await Bun.sleep(20);
    expect(closed).toBe(true);
  });
});

test("a search has time to hand over its partial answer before the turn gives up on it", async () => {
  const { SEARCH_WAIT_MS } = await import("../src/services/toolWait");
  const py = await Bun.file(new URL("../../tools/email/service.py", import.meta.url)).text();
  const seconds = (name: string) => Number(py.match(new RegExp(`^${name} = ([\\d.]+)`, "m"))![1]);
  expect(seconds("SEARCH_SECONDS")).toBe(10);
  expect((seconds("SEARCH_SECONDS") + seconds("FETCH_SECONDS")) * 1000).toBeLessThan(SEARCH_WAIT_MS);
});
