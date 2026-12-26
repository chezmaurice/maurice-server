// A project's folder in the member's library, and the documents proposed for
// it: whole folders where nearly all belongs, one by one elsewhere; nothing
// moves but what is named, and it is undone in one go.
import { afterAll, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

process.env.MAURICE_DATA_DIR ||= fs.mkdtempSync(path.join(tmpdir(), "maurice-pf-"));
const db = (await import("../src/db")).default;
const lib = await import("../src/services/files");
const disk = await import("../src/services/libraryDisk");
const P = await import("../src/services/projects");
const G = await import("../src/services/projectFiles");
const { undoBatch } = await import("../src/services/fileBatches");
const { runFileTool, fileToolsFor } = await import("../src/services/fileTools");
const router = (await import("../src/routes/projects")).default;
const { createSession } = await import("../src/services/auth");

const ADA = "pf-ada", BEN = "pf-ben";
const wipe = () => { for (const id of [ADA, BEN]) { const l = disk.libraryOf(id); if (l) fs.rmSync(l.root, { recursive: true, force: true }); disk.forgetRoot(id); db.run(`DELETE FROM users WHERE id = ?`, [id]); } };
beforeEach(() => {
  wipe();
  for (const id of [ADA, BEN]) db.run(`INSERT INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, id]);
  db.run(`INSERT INTO library_reading (member_id) VALUES (?)`, [ADA]);
  db.run(`INSERT INTO user_preferences (user_id, locale) VALUES (?, 'en')`, [ADA]);
});
afterAll(wipe);

const folder = (name: string, up: string | null = null) => lib.createFolder(ADA, up, name)!.id;
let n = 0;
/** A file, with the card it was given; none when `kind` is null. */
const file = (up: string | null, name: string, kind: string | null) => {
  const f = lib.saveFile(ADA, up, name, Buffer.from(`${name} ${n++}`))!;
  if (kind !== null) db.run(`INSERT INTO file_readings (file_id, version, status, reader, type, title, kind, read_at) VALUES (?, ?, 'read', 1, ?, ?, ?, datetime('now'))`, [f.id, f.version, kind, name, kind]);
  return f.id;
};
const project = (name = "Accounts") => (P.createProject(ADA, { name }) as { id: string }).id;
const place = (id: string) => { const f = lib.listLibrary(ADA).files.find((x) => x.id === id); return f?.folder_id ?? null; };
const ids = (g: any) => g.items.map((i: any) => i.id).sort();
const tool = (input: any, more: any = {}) => runFileTool("gather_for_project", input, { memberId: ADA, provider: "ollama", alone: true, ...more });

test("a folder of the project's name is made, taken when it is there, and never two projects'", () => {
  const p = project(), q = project("accounts");
  expect(P.getProject(p, ADA)!.folder).toBeNull();
  expect(G.setProjectFolder(ADA, p, "new")).toBe("ok");
  const f = P.getProject(p, ADA)!.folder!;
  expect(f).toMatchObject({ name: "Accounts", path: [], files: 0, shared_with: [] });
  expect(G.setProjectFolder(ADA, q, f.id)).toBe("refused");
  expect(G.setProjectFolder(ADA, q, "new")).toBe("ok");
  expect(P.getProject(q, ADA)!.folder!.id).not.toBe(f.id);
  // Left, it stays on the disk, and is found again.
  expect(G.setProjectFolder(ADA, p, null)).toBe("ok");
  expect(G.setProjectFolder(ADA, p, "new")).toBe("ok");
  expect(P.getProject(p, ADA)!.folder!.id).toBe(f.id);
  // In the trash, the project has none.
  lib.deleteFolder(ADA, f.id);
  expect(P.getProject(p, ADA)!.folder).toBeNull();
  // Someone else's, or someone else asking.
  const theirs = lib.createFolder(BEN, null, "Ben")!.id;
  expect(G.setProjectFolder(ADA, p, theirs)).toBe("refused");
  expect(G.setProjectFolder(BEN, p, "new")).toBe("not_found");
  // The project goes, the folder stays.
  const kept = P.getProject(q, ADA)!.folder!.id;
  P.deleteProject(q, ADA);
  expect(lib.listLibrary(ADA).folders.map((x) => x.id)).toContain(kept);
});

test("whole folders where nearly all belongs, single files elsewhere", async () => {
  const p = project();
  G.setProjectFolder(ADA, p, "new");
  const target = P.getProject(p, ADA)!.folder!.id;
  file(target, "there.txt", "invoice");
  const old = folder("Old accounts"), y = folder("2017", old), mix = folder("Mixed"), shut = folder("Closed");
  for (let i = 0; i < 5; i++) file(y, `i${i}.txt`, "invoice");
  file(old, "mail.txt", "email"); file(old, "unread.txt", null);
  const one = file(mix, "bill.txt", "invoice"); file(mix, "me.txt", "photo"); file(mix, "id.txt", "identity");
  const top = file(null, "loose.txt", "receipt"); file(null, "cv.txt", "cv");
  file(shut, "secret.txt", "invoice"); file(shut, "secret2.txt", "invoice"); lib.setPrivate(ADA, shut, true);

  expect((await G.gather(ADA, p))!.items).toEqual([]);
  G.chooseKinds(ADA, p, ["invoice", "receipt", "nonsense"]);
  const g = (await G.gather(ADA, p))!;
  expect(ids(g)).toEqual([old, one, top].sort());
  expect(g.items[0]).toMatchObject({ id: old, is: "folder", files: 7, matching: 5, unread: 1, others: [{ name: "email", count: 1 }], skipped: false });
  expect(g.kinds.find((k) => k.kind === "invoice")).toMatchObject({ count: 6, on: true, accounting: true });
  expect(g.kinds.find((k) => k.kind === "cv")).toMatchObject({ count: 1, on: false, accounting: false });

  // Moved: what is named and listed, no more; what is left aside is remembered.
  const did = await G.moveGathered(ADA, p, [old, top, shut], [one, "x"]) as any;
  expect(did).toMatchObject({ moved: 2, files: 8, left: [] });
  expect(lib.listLibrary(ADA).folders.find((f) => f.id === old)!.parent_id).toBe(target);
  expect(lib.listLibrary(ADA).folders.find((f) => f.id === shut)!.parent_id).toBeNull();
  expect(place(top)).toBe(target);
  expect(place(one)).toBe(mix);
  expect((await G.gather(ADA, p))!.items).toMatchObject([{ id: one, skipped: true }]);
  expect(P.getProject(p, ADA)!.folder!.files).toBe(9);

  expect(undoBatch(ADA, did.batch)).toEqual({ undone: 2, left: [] });
  expect(place(top)).toBeNull();
});

test("what is closed, attached, another project's or holds the project's own folder is never carried along", async () => {
  const p = project(), q = project("Other");
  const big = folder("Big"), a = folder("a", big), shut = folder("shut", big), other = folder("other", big), own = folder("own", big);
  const f1 = file(a, "1.txt", "invoice"), f2 = file(a, "2.txt", "invoice"), loose = file(big, "3.txt", "invoice");
  file(shut, "4.txt", "invoice"); file(other, "5.txt", "invoice"); file(other, "6.txt", "invoice"); file(own, "7.txt", "invoice");
  lib.setPrivate(ADA, shut, true); G.setProjectFolder(ADA, q, other); G.setProjectFolder(ADA, p, own); G.chooseKinds(ADA, p, ["invoice"]);
  expect(ids(await G.gather(ADA, p))).toEqual([a, loose].sort());
  // What Maurice may not see in a turn: its folder is not offered whole.
  expect(ids(await G.gather(ADA, p, (id) => id !== f2))).toEqual([f1, loose].sort());
});

test("Maurice proposes and moves nothing; a project needs its folder, and a yes for one", async () => {
  expect(fileToolsFor(ADA).map((t) => t.name)).not.toContain("gather_for_project");
  const bills = folder("Bills"); file(bills, "1.txt", "invoice"); file(bills, "2.txt", "invoice"); file(null, "cv.txt", "cv");
  const p = project();
  expect(fileToolsFor(ADA).map((t) => t.name)).toContain("gather_for_project");
  expect((await tool({ kinds: ["invoice"] })).isError).toBe(true);
  const none = await tool({ kinds: ["invoice"] }, { project: p });
  expect(none.text).toContain("no folder yet"); expect(none.text).toContain(bills);
  const made = await tool({ project: "ACCOUNTS", make_folder: true });
  expect(made.text).toContain("2 file(s), 2 of these kinds"); expect(made.text).toContain("Nothing was moved");
  const target = P.getProject(p, ADA)!.folder!;
  expect(lib.listLibrary(ADA).folders.find((f) => f.id === bills)!.parent_id).toBeNull();
  // Shared, it is said.
  lib.shareItem(ADA, target.id, BEN);
  expect((await tool({}, { project: p })).text).toContain(`SHARED with ${BEN}`);
  expect(P.projectPromptSection(P.getProject(p, ADA)!)).toContain(target.id);
  expect((await runFileTool("gather_for_project", {}, { memberId: ADA, provider: "ollama", alone: false, project: p })).isError).toBe(true);
  db.run(`DELETE FROM library_reading WHERE member_id = ?`, [ADA]);
  expect((await tool({}, { project: p })).isError).toBe(true);
});

test("a folder Maurice makes under a project's name is the project's", async () => {
  const p = project(), arrange = (steps: any[]) => runFileTool("arrange_files", { steps }, { memberId: ADA, provider: "ollama", alone: true });
  await arrange([{ do: "new_folder", name: "Papers/Accounts", to: "root" }]);
  expect(P.getProject(p, ADA)!.folder).toBeNull();
  expect((await arrange([{ do: "new_folder", name: "accounts", to: "root" }])).text).toContain(`folder of the project "Accounts"`);
  const f = P.getProject(p, ADA)!.folder!;
  expect(f).toMatchObject({ name: "accounts", path: [] });
  // One that has its folder keeps it.
  G.setProjectFolder(ADA, p, folder("Elsewhere"));
  expect((await arrange([{ do: "new_folder", name: "Accounts", to: "root" }])).text).not.toContain("project");
});

test("over the API: the member's own projects only", async () => {
  const p = project(), bills = folder("Bills"); file(bills, "1.txt", "invoice"); file(bills, "2.txt", "invoice");
  const call = (who: string, method: string, at: string, body?: unknown) => router.request(at, { method, headers: { Authorization: `Bearer ${createSession(who).token}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  expect((await call(ADA, "POST", `/${p}/gather/move`, { items: [bills] })).status).toBe(409);
  for (const [m, at, b] of [["PUT", "folder", { folder: "new" }], ["GET", "gather"], ["PUT", "gather", { kinds: [] }], ["POST", "gather/move", { items: [bills] }]] as const) {
    expect((await call(BEN, m, `/${p}/${at}`, b)).status).toBe(404);
  }
  expect((await call(ADA, "PUT", `/${p}/folder`, {})).status).toBe(400);
  expect((await (await call(ADA, "PUT", `/${p}/folder`, { folder: "new" })).json()).folder.name).toBe("Accounts");
  expect((await (await call(ADA, "PUT", `/${p}/gather`, { kinds: ["invoice"] })).json()).items).toHaveLength(1);
  expect(await (await call(ADA, "POST", `/${p}/gather/move`, { items: [bills], skip: [] })).json()).toMatchObject({ moved: 1, files: 2 });
  expect((await (await call(ADA, "GET", `/${p}/gather`)).json()).items).toEqual([]);
});
