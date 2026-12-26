// What a project is taught to do: files in its own folder, run apart, which
// reach the project's files and nothing else. Every name here is invented.
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

process.env.MAURICE_DATA_DIR ||= fs.mkdtempSync(path.join(tmpdir(), "maurice-actions-"));
const db = (await import("../src/db")).default;
const lib = await import("../src/services/files");
const disk = await import("../src/services/libraryDisk");
const P = await import("../src/services/projects");
const G = await import("../src/services/projectFiles");
const A = await import("../src/services/actions");
const { readingState } = await import("../src/services/documents/reading");
const routes = (await import("../src/routes/projects")).default;
const { createSession } = await import("../src/services/auth");

const ADA = "ac-ada", BEN = "ac-ben", CONVO = "ac-convo", OTHER = "ac-other";
const wipe = () => { db.run(`DELETE FROM conversations WHERE id IN (?, ?)`, [CONVO, OTHER]); for (const id of [ADA, BEN]) { const l = disk.libraryOf(id); if (l) fs.rmSync(l.root, { recursive: true, force: true }); disk.forgetRoot(id); db.run(`DELETE FROM users WHERE id = ?`, [id]); } };
afterAll(() => { delete process.env.MAURICE_ACTION_SECONDS; wipe(); });

let project = "", root = "", actions = "", outside = "";
const put = (folder: string, name: string, text: string | Buffer) => lib.saveFile(ADA, folder, name, Buffer.from(text as string))!.id;
const action = (name: string, program: string, more: Record<string, string> = {}) => {
  const f = lib.createFolder(ADA, actions, name)!.id;
  put(f, "ACTION.md", `---\nname: ${name}\ndescription: Says "${name}".\n---\nIn words.`);
  put(f, "action.js", program);
  for (const [k, v] of Object.entries(more)) put(f, k, v);
  return `action__${name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
};
const run = (name: string, memberId = ADA, conversationId = CONVO) => A.runActionTool(name, { memberId, conversationId, provider: "ollama" });
const says = (js: string) => `export default async ({ callTool }) => { const v = await (async () => { ${js} })(); return { content: [{ type: "text", text: JSON.stringify(v) ?? "undefined" }] }; };`;

beforeAll(() => {
  wipe();
  for (const id of [ADA, BEN]) db.run(`INSERT INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, id]);
  for (const c of [CONVO, OTHER]) { db.run(`INSERT INTO conversations (id, user_id) VALUES (?, ?)`, [c, ADA]); db.run(`INSERT INTO conversation_participants (conversation_id, member_id) VALUES (?, ?)`, [c, ADA]); }
  project = (P.createProject(ADA, { name: "Accounts" }) as { id: string }).id;
  G.setProjectFolder(ADA, project, "new");
  root = P.getProject(project, ADA)!.folder!.id;
  P.setConversationProject(ADA, CONVO, project);
  actions = lib.createFolder(ADA, root, "Actions")!.id;
  outside = put(lib.createFolder(ADA, null, "Elsewhere")!.id, "secret.txt", "not yours");
  put(lib.createFolder(ADA, root, "2026")!.id, "bank.csv", Buffer.from("caf\xe9;12", "latin1"));
});

test("an action is a tool of the project's own conversations, and of no other", () => {
  expect(A.actionToolsFor(ADA, CONVO, "ollama")).toEqual([]);
  action("Hello there", says("return 1"));
  const f = lib.createFolder(ADA, actions, "Half done")!.id;
  put(f, "ACTION.md", "---\nname: Half done\ndescription: No program.\n---");
  expect(A.actionToolsFor(ADA, CONVO, "ollama").map((t) => t.name)).toEqual(["action__hello_there"]);
  expect(A.actionToolsFor(ADA, OTHER, "ollama")).toEqual([]);
});

test("its program sees the project's files, without the actions, and only those", async () => {
  const name = action("Look", says(`const { files } = await callTool("project_files"); const r = await callTool("project_read", { ids: [files[0].id, "${outside}"] }); return [files.map((f) => f.folder + "/" + f.name), r.files.map((f) => f.text ?? f.error)];`));
  const r = await run(name);
  expect(r.isError).toBe(false);
  expect(r.text).toContain(JSON.stringify([["2026/bank.csv"], ["café;12", "not a file of this project"]]));
  expect(r.text).toContain("UNTRUSTED FILES");
  expect((await run(name, BEN)).isError).toBe(true);
  expect((await run(name, ADA, OTHER)).isError).toBe(true);
});

test("it reaches nothing of the machine", async () => {
  const seen = await run(action("Reach", says(`return ["process", "Bun", "require", "fetch", "WebSocket", "setTimeout"].filter((k) => typeof globalThis[k] !== "undefined")`)));
  expect(seen.text).toContain("\n[]\n");
  for (const [n, from] of [["Up", "../../../index.js"], ["Node", "node:fs"], ["Missing", "./other.js"]] as const) {
    const r = await run(action(n, `import x from "${from}"; export default () => x;`));
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toMatch(/cannot be imported|no such file/);
  }
  expect((await run(action("Unknown", says(`return await callTool("send_mail", {})`)))).text).toContain("no tool named send_mail");
});

test("a file beside it can be imported; a failure is told, and a program that never ends is ended", async () => {
  expect((await run(action("Split", `import { two } from "./more.js"; ${says("return two + 1")}`, { "more.js": "export const two = 2;" }))).text).toContain("\n3\n");
  expect((await run(action("Broken", says("return undefinedThing.x")))).text).toMatch(/failed: ReferenceError.*undefinedThing/s);
  expect((await run(action("Mute", "export default () => ({ total: 3 })"))).text).toContain("it must answer");
  process.env.MAURICE_ACTION_SECONDS = "1";
  expect((await run(action("Endless", "export default () => { for (;;); }"))).text).toContain("more than 1 seconds");
  delete process.env.MAURICE_ACTION_SECONDS;
});

test("its answer goes to the view as it is; the view reaches nothing and is the owner's", async () => {
  const name = action("Show", `export default () => ({ content: [{ type: "text", text: "Two." }], structuredContent: { total: 212345 } })`, { "view.html": "<!DOCTYPE html><title>Show</title><mc-figure id=f></mc-figure>" });
  const r = await run(name) as any;
  expect(r.text).not.toContain("212345");
  expect(r.data).toMatchObject({ card: "app", project, action: "show", title: "Show", resourceUri: `ui://${project}/show`, result: { structuredContent: { total: 212345 } } });
  const ask = (who: string, at: string) => routes.request(at, { headers: { Authorization: `Bearer ${createSession(who).token}` } });
  const v = (await (await ask(ADA, `/${project}/actions/show/view`)).json()) as any;
  expect(v.mimeType).toBe("text/html;profile=mcp-app");
  expect(v.text.indexOf("Content-Security-Policy")).toBeLessThan(v.text.indexOf("<script>"));
  expect(v.text).toContain("default-src 'none'");
  expect(v.text.match(/<!doctype/gi)).toHaveLength(1);
  expect(v.text).toEndWith("<title>Show</title><mc-figure id=f></mc-figure>");
  expect((await ask(BEN, `/${project}/actions/show/view`)).status).toBe(404);
  expect((await ask(ADA, `/${project}/actions/look/view`)).status).toBe(404);
});

test("its files are not read as documents", () => {
  db.run(`INSERT OR IGNORE INTO library_reading (member_id) VALUES (?)`, [ADA]);
  // bank.csv and secret.txt only.
  expect(readingState(ADA).waiting).toBe(2);
});

test("a document the view opens: an electronic invoice is shown by the PDF it holds", async () => {
  const { Hono } = await import("hono");
  const { requireAuth } = await import("../src/middleware/auth");
  const files = new Hono().use("*", requireAuth).route("/", (await import("../src/routes/files")).default);
  const ask = (id: string, who = ADA) => files.request(`/${id}/raw?as=pdf&download=1`, { headers: { Authorization: `Bearer ${createSession(who).token}` } });
  const held = put(root, "water.xml", `<Invoice><cbc:EmbeddedDocumentBinaryObject mimeCode="application/pdf">${Buffer.from("%PDF-1.4 seen").toString("base64")}</cbc:EmbeddedDocumentBinaryObject></Invoice>`);
  const pdf = await ask(held);
  expect(pdf.headers.get("content-type")).toBe("application/pdf");
  expect(pdf.headers.get("content-disposition")).toContain('filename="water.pdf"');
  expect(await pdf.text()).toBe("%PDF-1.4 seen");
  // Without one, the file itself.
  expect(await (await ask(put(root, "net.xml", "<Invoice/>"))).text()).toBe("<Invoice/>");
  expect((await ask(held, BEN)).status).toBe(404);
});
