/**
 * The files library shared between members, its versions and its trash
 * (services/files.ts), and Maurice's hands in it (services/fileTools.ts).
 * INV-ISO-01: what is not shared is not seen, by any route or tool.
 * INV-IA-01: what a member shares goes to a provider on their own yes.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";

process.env.MAURICE_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), "maurice-files-shared-"));

const db = (await import("../src/db")).default;
const lib = await import("../src/services/files");
const { runFileTool, fileToolsFor } = await import("../src/services/fileTools");
const { purgeMauriceDb } = await import("../src/services/memberErase");
const routes = (await import("../src/routes/files")).default;
const composer = (await import("../src/routes/composer")).default;
const { putOnTable } = await import("../src/services/composer/roomTable");

const ADA = "fs-ada", BEN = "fs-ben", CLEO = "fs-cleo", GUS = "fs-gus";
const ALL = [ADA, BEN, CLEO, GUS];
const wipe = () => { for (const id of ALL) db.run(`DELETE FROM users WHERE id = ?`, [id]); db.run(`DELETE FROM conversations WHERE id LIKE 'fs-%'`); };
beforeEach(() => {
  delete process.env.MAURICE_FILES_QUOTA_BYTES;
  wipe();
  for (const id of ALL) db.run(`INSERT INTO users (id, username, display_name, role) VALUES (?, ?, ?, ?)`, [id, id, id, id === GUS ? "guest" : "standard"]);
});
afterAll(() => { delete process.env.MAURICE_FILES_QUOTA_BYTES; wipe(); });

const b = (s: string) => Buffer.from(s);
const text = (u: string, id: string, v?: number) => { const f = lib.openFile(u, id, v); return f && fs.readFileSync(f.path, "utf8"); };
const seen = (u: string) => { const s = lib.sharedWith(u); return [...s.folders, ...s.files].map((x) => x.name).sort(); };
const onDisk = () => fs.readdirSync(lib.filesDir).length;
const as = (u: string) => {
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("userId" as never, u as never); return next(); });
  app.route("/f", routes); app.route("/c", composer);
  return (p: string, init?: RequestInit) => app.request(p, init);
};
const post = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

function accounts() {
  const outer = lib.createFolder(ADA, null, "Private")!;
  const shared = lib.createFolder(ADA, outer.id, "Accounts")!;
  const inner = lib.createFolder(ADA, shared.id, "2026")!;
  const secret = lib.saveFile(ADA, outer.id, "diary.txt", b("secret"))!;
  const bill = lib.saveFile(ADA, inner.id, "bill.txt", b("120 euros"))!;
  lib.shareItem(ADA, shared.id, BEN);
  return { outer, shared, inner, secret, bill };
}

describe("a shared folder", () => {
  test("is seen with all it holds, and nothing around it", () => {
    const { outer, shared, inner, secret, bill } = accounts();
    expect(seen(BEN)).toEqual(["2026", "Accounts", "bill.txt"]);
    const root = lib.sharedWith(BEN).folders.find((f) => f.id === shared.id)!;
    expect(root.parent_id).toBeNull(); // not even the id of where it sits
    expect(text(BEN, bill.id)).toBe("120 euros");
    expect(text(BEN, secret.id)).toBeNull();
    expect(seen(CLEO)).toEqual([]);
    expect(text(CLEO, bill.id)).toBeNull();
    expect(lib.listLibrary(BEN).files).toEqual([]);
    // Each write through another's id fails the same way.
    expect(lib.replaceContent(CLEO, bill.id, b("x")).ok).toBe(false);
    expect(lib.updateFile(CLEO, bill.id, { name: "x" })).toBeNull();
    expect(lib.deleteFile(CLEO, bill.id)).toBe(false);
    expect(lib.createFolder(BEN, outer.id, "x")).toBeNull();
    expect(lib.listVersions(CLEO, bill.id)).toBeNull();
    // Taken back, it is gone at once, what is below included.
    expect(lib.unshareItem(CLEO, shared.id, BEN)).toBe(false);
    expect(lib.unshareItem(ADA, shared.id, BEN)).toBe(true);
    expect(seen(BEN)).toEqual([]);
    expect(text(BEN, bill.id)).toBeNull();
    expect(lib.updateFolder(BEN, inner.id, { name: "x" })).toBeNull();
  });

  test("what a member adds is the owner's, and stays when they leave", () => {
    const { shared } = accounts();
    const f = lib.saveFile(BEN, shared.id, "receipt.txt", b("9 euros"))!;
    expect(lib.listLibrary(ADA).files.map((x) => x.name)).toContain("receipt.txt");
    expect(lib.unshareItem(BEN, shared.id, BEN)).toBe(true);
    expect(text(ADA, f.id)).toBe("9 euros");
    expect(text(BEN, f.id)).toBeNull();
    purgeMauriceDb(db, BEN, "account");
    expect(text(ADA, f.id)).toBe("9 euros");
  });

  test("a member tidies inside it, not the share itself, nor out of it", () => {
    const { shared, inner, bill } = accounts();
    const other = lib.createFolder(ADA, null, "Other")!;
    lib.shareItem(ADA, other.id, BEN); lib.shareItem(ADA, other.id, CLEO);
    const sub = lib.createFolder(BEN, shared.id, "March")!;
    expect(lib.updateFile(BEN, bill.id, { folder_id: sub.id, name: "march bill.txt" })?.folder_id).toBe(sub.id);
    expect(lib.updateFolder(BEN, shared.id, { name: "Mine" })).toBeNull();
    expect(lib.updateFolder(BEN, shared.id, { parent_id: null })).toBeNull();
    expect(lib.updateFile(BEN, bill.id, { folder_id: null })).toBeNull();
    // Into a folder Cleo sees as well: only Ada widens an audience.
    expect(lib.updateFile(BEN, bill.id, { folder_id: other.id })).toBeNull();
    expect(lib.updateFile(ADA, bill.id, { folder_id: other.id })).not.toBeNull();
    expect(text(CLEO, bill.id)).toBe("120 euros");
    // Deleting: what they added themselves only.
    const own = lib.saveFile(BEN, inner.id, "oops.txt", b("x"))!;
    const adas = lib.saveFile(ADA, inner.id, "keep.txt", b("y"))!;
    expect(lib.deleteFile(BEN, own.id)).toBe(true);
    expect(lib.deleteFile(BEN, adas.id)).toBe(false);
    expect(lib.deleteFolder(BEN, inner.id)).toBe(false);
  });

  test("one's own folder moved into it is handed over whole", () => {
    const { shared } = accounts();
    const mine = lib.createFolder(BEN, null, "Trips")!;
    const f = lib.saveFile(BEN, mine.id, "train.txt", b("55"))!;
    lib.shareItem(BEN, mine.id, CLEO);
    expect(lib.updateFolder(BEN, mine.id, { parent_id: shared.id })).not.toBeNull();
    expect(lib.listLibrary(BEN).files).toEqual([]);
    expect(lib.listLibrary(ADA).files.map((x) => x.id)).toContain(f.id);
    expect(text(CLEO, f.id)).toBeNull(); // Ben's share does not outlive his ownership
    expect(text(BEN, f.id)).toBe("55");
  });
});

describe("content, versions and the trash", () => {
  test("replacing keeps the former content; a stale base is refused", () => {
    const { bill } = accounts();
    const r = lib.replaceContent(BEN, bill.id, b("130 euros"), 1);
    expect(r.ok && r.file.version).toBe(2);
    const stale = lib.replaceContent(ADA, bill.id, b("140"), 1);
    expect(stale.ok).toBe(false);
    expect(!stale.ok && stale.error).toBe("changed");
    expect(text(ADA, bill.id)).toBe("130 euros");
    expect(text(ADA, bill.id, 1)).toBe("120 euros");
    expect(lib.listVersions(ADA, bill.id)!.map((v) => [v.version, v.author_id])).toEqual([[1, ADA]]);
    lib.restoreVersion(ADA, bill.id, 1);
    expect(text(ADA, bill.id)).toBe("120 euros");
    expect(lib.listVersions(ADA, bill.id)!.map((v) => [v.version, v.author_id])).toEqual([[2, BEN], [1, ADA]]);
    // The same bytes again are no new version.
    const same = lib.replaceContent(ADA, bill.id, b("120 euros"));
    expect(same.ok && same.file.version).toBe(3);
  });

  test("a deleted folder comes back whole, or goes for good after thirty days", () => {
    const { shared, inner, bill } = accounts();
    lib.replaceContent(ADA, bill.id, b("v2"));
    const before = onDisk();
    expect(lib.deleteFolder(ADA, shared.id)).toBe(true);
    expect(seen(BEN)).toEqual([]);
    expect(text(BEN, bill.id)).toBeNull();
    expect(lib.readFile(ADA, bill.id)).toBeNull();
    expect(lib.saveFile(ADA, inner.id, "x.txt", b("x"))).toBeNull();
    expect(lib.listTrash(ADA).map((t) => t.name)).toEqual(["Accounts"]);
    expect(lib.restoreItem(BEN, shared.id)).toBe(false);
    expect(lib.restoreItem(ADA, shared.id)).toBe(true);
    expect(seen(BEN)).toEqual(["2026", "Accounts", "bill.txt"]);
    lib.deleteFolder(ADA, shared.id);
    expect(lib.sweepLibrary(Date.now() + 29 * 86400_000)).toBe(0);
    expect(lib.sweepLibrary(Date.now() + 31 * 86400_000)).toBe(1);
    expect(onDisk()).toBe(before - 2); // the file and its former content
    expect(db.query(`SELECT 1 FROM library_shares WHERE item_id = ?`).get(shared.id)).toBeNull();
  });

  test("the past gives way to the present, never the reverse", () => {
    process.env.MAURICE_FILES_QUOTA_BYTES = "100";
    const f = lib.saveFile(ADA, null, "a.txt", Buffer.alloc(40, 1))!;
    lib.replaceContent(ADA, f.id, Buffer.alloc(40, 2));
    expect(lib.listVersions(ADA, f.id)!.length).toBe(1);
    lib.saveFile(ADA, null, "b.txt", Buffer.alloc(40, 3));
    expect(lib.listVersions(ADA, f.id)!.length).toBe(0);
    expect(() => lib.replaceContent(ADA, f.id, Buffer.alloc(70, 4))).toThrow(lib.QuotaExceeded);
    expect(lib.listLibrary(ADA).files.length).toBe(2);
  });

  test("erasing the owner takes their files' former contents too", () => {
    const { bill } = accounts();
    lib.replaceContent(ADA, bill.id, b("v2"));
    expect(purgeMauriceDb(db, ADA, "data").files.length).toBe(3);
    expect(seen(BEN)).toEqual([]);
  });
});

describe("the routes", () => {
  test("an app from before sees its own library, and the listing has a mark", async () => {
    accounts();
    const r = await as(BEN)("/f");
    const body = await r.json() as any;
    expect(body.folders).toEqual([]); expect(body.files).toEqual([]);
    expect(body.shared.folders.length).toBe(2);
    const etag = r.headers.get("ETag")!;
    expect((await as(BEN)("/f", { headers: { "If-None-Match": etag } })).status).toBe(304);
    lib.saveFile(ADA, body.shared.folders.find((f: any) => f.name === "2026").id, "new.txt", b("n"));
    expect((await as(BEN)("/f", { headers: { "If-None-Match": etag } })).status).toBe(200);
  });

  test("sharing is the owner's, and never with a guest", async () => {
    const { shared, bill } = accounts();
    expect((await as(BEN)(`/f/${shared.id}/share`, post({ member_id: CLEO }))).status).toBe(404);
    expect((await as(ADA)(`/f/${shared.id}/share`, post({ member_id: GUS }))).status).toBe(400);
    expect((await as(ADA)(`/f/${bill.id}/share`, post({ member_id: CLEO }))).status).toBe(200);
    expect(seen(CLEO)).toEqual(["bill.txt"]);
  });

  test("content, conflict, and a name that cannot break the header", async () => {
    const { bill } = accounts();
    expect((await as(BEN)(`/f/${bill.id}/content?base=1`, { method: "PUT", body: "two" })).status).toBe(200);
    const late = await as(ADA)(`/f/${bill.id}/content?base=1`, { method: "PUT", body: "three" });
    expect(late.status).toBe(409);
    expect((await late.json() as any).file.version).toBe(2);
    lib.updateFile(ADA, bill.id, { name: `é"\r\nX: y.svg` });
    const raw = await as(BEN)(`/f/${bill.id}/raw`);
    expect(await raw.text()).toBe("two");
    expect(raw.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(raw.headers.get("X")).toBeNull();
    expect((await as(CLEO)(`/f/${bill.id}/raw`)).status).toBe(404);
  });

  test("a folder on a room's table opens for the room, and only what it holds", async () => {
    const { shared, secret, bill } = accounts();
    db.run(`INSERT INTO conversations (id, user_id, title) VALUES ('fs-room', ?, 'r')`, [ADA]);
    for (const m of [ADA, CLEO]) db.run(`INSERT OR IGNORE INTO conversation_participants (conversation_id, member_id, role) VALUES ('fs-room', ?, 'member')`, [m]);
    const put = putOnTable("fs-room", ADA, { type: "folder", id: shared.id });
    expect(put.ok).toBe(true);
    const at = `/c/context/fs-room/table/${encodeURIComponent(`folder:${shared.id}`)}/files`;
    expect((await (await as(CLEO)(at)).json() as any).files).toEqual([{ id: bill.id, name: "bill.txt", kind: "text", size_bytes: 9, path: "2026" }]);
    expect(await (await as(CLEO)(`${at}/${bill.id}/raw`)).text()).toBe("120 euros");
    expect((await as(CLEO)(`${at}/${secret.id}/raw`)).status).toBe(404);
    expect((await as(BEN)(at)).status).toBe(403);
  });
});

describe("Maurice in the files", () => {
  const run = (u: string, name: string, input: any, provider = "ollama", alone = true) => runFileTool(name, input, { memberId: u, provider, alone });

  test("has the tools only where there is something, and never in a room", async () => {
    expect(fileToolsFor(BEN)).toEqual([]);
    accounts();
    expect(fileToolsFor(BEN).map((t) => t.name)).toEqual(["browse_files", "read_file", "arrange_files"]);
    expect((await run(BEN, "browse_files", {}, "ollama", false)).isError).toBe(true);
  });

  test("finds and reads what the member may, and nothing else", async () => {
    const { bill, secret } = accounts();
    const list = (await run(BEN, "browse_files", {})).text;
    expect(list).toContain("bill.txt"); expect(list).toContain(`Shared by ${ADA}`); expect(list).not.toContain("diary");
    expect((await run(ADA, "browse_files", { query: "BILL" })).text).toContain("in Private / Accounts / 2026");
    expect((await run(BEN, "read_file", { file_id: bill.id })).text).toContain("120 euros");
    expect((await run(BEN, "read_file", { file_id: secret.id })).isError).toBe(true);
  });

  test("what a member shares waits for their own yes to the provider", async () => {
    const { bill } = accounts();
    const list = (await run(BEN, "browse_files", {}, "scaleway")).text;
    expect(list).not.toContain("bill.txt"); expect(list).toContain("3 item(s)");
    expect((await run(BEN, "read_file", { file_id: bill.id }, "scaleway")).isError).toBe(true);
    // And what they dropped into someone else's folder.
    const f = lib.saveFile(BEN, lib.sharedWith(BEN).folders[0]!.id, "from-ben.txt", b("words"))!;
    expect((await run(ADA, "read_file", { file_id: f.id }, "scaleway")).isError).toBe(true);
    expect((await run(ADA, "read_file", { file_id: bill.id }, "scaleway")).isError).toBe(false);
  });

  test("tidies in steps, and shows nobody anything unasked", async () => {
    const { shared, secret } = accounts();
    const x = lib.saveFile(ADA, null, "scan001.txt", b("rent"))!;
    const r = await run(ADA, "arrange_files", { steps: [
      { do: "new_folder", name: "Rent", as: "rent" },
      { do: "rename", id: x.id, name: "2026-01 rent.txt" },
      { do: "move", id: x.id, to: "rent" },
      { do: "move", id: secret.id, to: shared.id },
    ] });
    expect(r.text).toStartWith("3 of 4"); expect(r.text).toContain(`${BEN} would see it`);
    expect(text(BEN, secret.id)).toBeNull();
    const folder = lib.listLibrary(ADA).folders.find((f) => f.name === "Rent")!;
    expect(lib.listLibrary(ADA).files.find((f) => f.id === x.id)).toMatchObject({ name: "2026-01 rent.txt", folder_id: folder.id });
    expect((await run(ADA, "arrange_files", { steps: [{ do: "move", id: secret.id, to: shared.id, visible_to_others: true }] })).isError).toBe(false);
    expect(text(BEN, secret.id)).toBe("secret");
  });
});
