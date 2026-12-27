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
const disk = await import("../src/services/libraryDisk");
const { listBatches, undoBatch } = await import("../src/services/fileBatches");
const { runFileTool, fileToolsFor } = await import("../src/services/fileTools");
const { setGuestContacts, setUserRole } = await import("../src/services/users");
const { purgeMauriceDb } = await import("../src/services/memberErase");
const routes = (await import("../src/routes/files")).default;
const composer = (await import("../src/routes/composer")).default;
const { putOnTable } = await import("../src/services/composer/roomTable");
const { freezeItems, resolveSpecAttachments, resolveSpecToText } = await import("../src/services/composer/specs");
type ContextSpec = import("../src/services/composer/specs").ContextSpec;
const { aiAllowed, setConsent } = await import("../src/services/aiConsent");

const ADA = "fs-ada", BEN = "fs-ben", CLEO = "fs-cleo", GUS = "fs-gus";
const ALL = [ADA, BEN, CLEO, GUS];
const wipe = () => { for (const id of ALL) { const l = disk.libraryOf(id); if (l) fs.rmSync(l.root, { recursive: true, force: true }); disk.forgetRoot(id); db.run(`DELETE FROM users WHERE id = ?`, [id]); } db.run(`DELETE FROM conversations WHERE id LIKE 'fs-%'`); };
beforeEach(() => {
  delete process.env.MAURICE_FILES_QUOTA_BYTES;
  wipe();
  for (const id of ALL) db.run(`INSERT INTO users (id, username, display_name, role) VALUES (?, ?, ?, ?)`, [id, id, id, id === GUS ? "guest" : "standard"]);
});
afterAll(() => { delete process.env.MAURICE_FILES_QUOTA_BYTES; wipe(); });

describe("what goes to a provider", () => {
  const P = "scaleway";
  const read = async (who: string, id: string) => (await runFileTool("read_file", { file_id: id }, turn(who))).text;
  const turn = (who: string) => ({ memberId: who, provider: P, alone: true });
  const attached = (who: string, item: unknown, may?: (id: string) => boolean) => {
    const { spec } = freezeItems(who, [item] as never) as { spec: ContextSpec };
    return { spec, text: () => resolveSpecToText(who, spec, may).items.map((i) => i.text).join("\n"), binaries: () => resolveSpecAttachments(who, spec, may).map((a) => a.name) };
  };
  const agreed = (id: string) => aiAllowed(id, P);

  test("a file shared out of a closed folder stays closed", async () => {
    const f = lib.createFolder(ADA, null, "Health")!, s = lib.saveFile(ADA, f.id, "results.txt", b("SECRET"))!;
    for (const id of ALL) setConsent(id, "accepted", [P]);
    lib.shareItem(ADA, s.id, BEN);
    expect(await read(BEN, s.id)).toContain("SECRET");
    lib.setPrivate(ADA, f.id, true);
    expect(await read(BEN, s.id)).not.toContain("SECRET");
    expect(text(BEN, s.id)).toBe("SECRET"); // closed to Maurice, not to Ben
  });

  test("the words of whoever refused do not go, whoever's file they are in", async () => {
    const f = lib.createFolder(ADA, null, "House")!, s = lib.saveFile(ADA, f.id, "list.txt", b("ada's"))!;
    lib.shareItem(ADA, f.id, BEN); lib.shareItem(ADA, f.id, CLEO);
    for (const id of ALL) setConsent(id, "accepted", [P]);
    setConsent(BEN, "declined", []);
    expect(await read(CLEO, s.id)).toContain("ada's");
    lib.replaceContent(BEN, s.id, b("BENS-WORDS"));
    const n = lib.saveFile(BEN, f.id, "new.txt", b("BENS-NEW"))!, pic = lib.saveFile(BEN, f.id, "pic.png", b("BENS-PIC"))!;
    for (const who of [ADA, CLEO]) for (const x of [s, n]) expect(await read(who, x.id)).not.toContain("BENS");
    for (const item of [{ type: "folder", id: f.id }, { type: "file", id: n.id }, { type: "file", id: pic.id }]) {
      const a = attached(ADA, item, agreed);
      expect(a.text()).not.toContain("BENS");
      expect(a.text()).toContain("withheld");
      expect(a.binaries()).toEqual([]);
    }
    // Put back by someone else, they are still Ben's.
    lib.replaceContent(ADA, s.id, b("ada again"));
    expect(await read(CLEO, s.id)).toContain("ada again");
    lib.restoreVersion(ADA, s.id, 2);
    expect(text(ADA, s.id)).toBe("BENS-WORDS");
    expect(await read(CLEO, s.id)).not.toContain("BENS");
    setConsent(BEN, "accepted", [P]);
    expect(attached(ADA, { type: "folder", id: f.id }, agreed).text()).toContain("BENS-NEW");
  });

  test("a file nobody is named for keeps its author when it is handed over", async () => {
    const f = lib.createFolder(ADA, null, "House")!, own = lib.createFolder(BEN, null, "Trips")!;
    lib.shareItem(ADA, f.id, BEN); lib.shareItem(ADA, f.id, CLEO);
    const s = lib.saveFile(BEN, own.id, "old.txt", b("BENS-OLD"))!;
    db.run(`UPDATE files SET added_by = NULL, content_by = NULL WHERE id = ?`, [s.id]); // found on the disk
    db.run(`UPDATE folders SET added_by = NULL WHERE id = ?`, [own.id]);
    for (const id of ALL) setConsent(id, "accepted", [P]);
    setConsent(BEN, "declined", []);
    lib.updateFolder(BEN, own.id, { parent_id: f.id });
    for (const who of [ADA, CLEO]) expect(await read(who, s.id)).not.toContain("BENS");
    expect(attached(ADA, { type: "folder", id: f.id }, agreed).text()).not.toContain("BENS");
    setConsent(BEN, "accepted", [P]);
    expect(await read(ADA, s.id)).toContain("BENS-OLD");
  });

  test("attaching a folder does not open what is closed in it, then or since", () => {
    const f = lib.createFolder(ADA, null, "Papers")!, sub = lib.createFolder(ADA, f.id, "Closed")!, deep = lib.createFolder(ADA, sub.id, "Deep")!;
    lib.saveFile(ADA, f.id, "open.txt", b("OPEN"));
    const s = lib.saveFile(ADA, deep.id, "s.txt", b("SECRET"))!;
    lib.saveFile(ADA, deep.id, "scan.png", b("SCAN"));
    const before = attached(ADA, { type: "folder", id: f.id }), alone = attached(ADA, { type: "file", id: s.id });
    expect(before.text()).toContain("SECRET"); expect(before.binaries()).toEqual(["scan.png"]);
    lib.setPrivate(ADA, sub.id, true);
    expect(before.text()).toContain("OPEN"); expect(before.text()).not.toContain("SECRET"); expect(before.text()).toContain("2 attached file(s) are withheld");
    expect(before.binaries()).toEqual([]);
    expect(alone.text()).not.toContain("SECRET");
    const now = attached(ADA, { type: "folder", id: f.id });
    expect(now.text()).toBe("# open.txt\n\nOPEN");
    expect(JSON.stringify(now.spec)).not.toContain(s.id);
    lib.setPrivate(ADA, sub.id, false);
    expect(before.text()).toContain("SECRET");
  });
});

const b = (s: string) => Buffer.from(s);
const text = (u: string, id: string, v?: number) => { const f = lib.openFile(u, id, v); return f && fs.readFileSync(f.path, "utf8"); };
const seen = (u: string) => { const s = lib.sharedWith(u); return [...s.folders, ...s.files].map((x) => x.name).sort(); };
const root = (u: string) => disk.rootOf(u);
/** Every file under a member's folder, by its path; without `.maurice/owner`. */
const paths = (u: string) => (fs.readdirSync(root(u), { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter((e) => e.isFile())
  .map((e) => path.relative(root(u), path.join(e.parentPath, e.name))).filter((p) => p !== ".maurice/owner").sort();
const onDisk = () => paths(ADA).length;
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

  test("sharing is the owner's, and with a guest only within their reach", async () => {
    const { shared, bill } = accounts();
    expect((await as(BEN)(`/f/${shared.id}/share`, post({ member_id: CLEO }))).status).toBe(404);
    expect((await as(ADA)(`/f/${shared.id}/share`, post({ member_id: GUS }))).status).toBe(400);
    expect((await as(ADA)(`/f/${bill.id}/share`, post({ member_id: CLEO }))).status).toBe(200);
    expect(seen(CLEO)).toEqual(["bill.txt"]);
  });

  test("a guest sees what a contact shares and nothing else, until the contact ends", async () => {
    const { shared, secret, bill } = accounts();
    setGuestContacts(GUS, [ADA]);
    expect((await as(ADA)(`/f/${shared.id}/share`, post({ member_id: GUS }))).status).toBe(200);
    expect(seen(GUS)).toEqual(["2026", "Accounts", "bill.txt"]);
    expect((await as(GUS)(`/f/${secret.id}/raw`)).status).toBe(404);
    expect((await as(GUS)(`/f/${bill.id}/raw`)).status).toBe(200);
    // Ben is not one of the guest's contacts, in either direction.
    const bens = lib.saveFile(BEN, null, "ben.txt", b("b"))!, own = lib.saveFile(GUS, null, "gus.txt", b("g"))!;
    expect((await as(BEN)(`/f/${bens.id}/share`, post({ member_id: GUS }))).status).toBe(400);
    expect((await as(GUS)(`/f/${own.id}/share`, post({ member_id: BEN }))).status).toBe(400);
    expect((await as(GUS)(`/f/${own.id}/share`, post({ member_id: ADA }))).status).toBe(200);
    // Another contact added changes nothing; the first one removed ends both ways.
    setGuestContacts(GUS, [ADA, CLEO]);
    expect(seen(GUS)).toContain("bill.txt");
    setGuestContacts(GUS, [CLEO]);
    expect(seen(GUS)).toEqual([]);
    expect(seen(ADA)).toEqual([]);
    expect((await as(GUS)(`/f/${bill.id}/raw`)).status).toBe(404);
    setGuestContacts(GUS, [ADA]);
    expect(seen(GUS)).toEqual([]);
    expect(seen(BEN)).toContain("bill.txt");
  });

  test("a member made a guest keeps only their contacts' shares; a guest made a member keeps them all", () => {
    const { bill } = accounts();
    setUserRole(BEN, "guest");
    setGuestContacts(BEN, [CLEO]);
    expect(seen(BEN)).toEqual([]);
    setGuestContacts(GUS, [ADA]);
    lib.shareItem(ADA, bill.id, GUS);
    setUserRole(GUS, "standard");
    setGuestContacts(GUS, []);
    expect(seen(GUS)).toEqual(["bill.txt"]);
  });

  test("Maurice asks before he puts something where a guest would see it", async () => {
    const { shared, secret } = accounts();
    setGuestContacts(GUS, [ADA]);
    lib.unshareItem(ADA, shared.id, BEN);
    lib.shareItem(ADA, shared.id, GUS);
    const r = await runFileTool("arrange_files", { steps: [{ do: "move", id: secret.id, to: shared.id }] }, { memberId: ADA, provider: "ollama", alone: true });
    expect(r.text).toContain("not moved");
    expect(seen(GUS)).not.toContain("diary.txt");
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
    expect(fileToolsFor(BEN).map((t) => t.name)).toEqual(["browse_files", "read_file", "arrange_files", "show_file", "duplicate_files"]);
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

describe("the library on the disk", () => {
  const sync = () => lib.syncLibrary(ADA);
  const mine = (id: string) => lib.listLibrary(ADA).files.find((f) => f.id === id);
  const at = (...p: string[]) => path.join(root(ADA), ...p);

  test("is folders and files under their own names, and follows every change", () => {
    const { bill, inner, outer } = accounts();
    expect(paths(ADA)).toEqual(["Private/Accounts/2026/bill.txt", "Private/diary.txt"]);
    lib.updateFile(ADA, bill.id, { name: "January.txt", folder_id: null });
    expect(paths(ADA)).toEqual(["January.txt", "Private/diary.txt"]);
    expect(lib.saveFile(ADA, null, "January.txt", b("other"))!.name).toBe("January (2).txt");
    lib.updateFolder(ADA, inner.id, { name: "../../out", parent_id: null });
    expect(fs.existsSync(at("..-..-out")) || fs.existsSync(at("_.-..-out"))).toBe(true);
    lib.deleteFolder(ADA, outer.id);
    expect(fs.existsSync(at("Private"))).toBe(false);
    fs.mkdirSync(at("Private")); // someone made another meanwhile
    lib.restoreItem(ADA, outer.id);
    expect(fs.readFileSync(at("Private (2)", "diary.txt"), "utf8")).toBe("secret");
  });

  test("what is moved by hand stays the same item, with its shares and its past", async () => {
    const { bill, shared } = accounts();
    lib.replaceContent(ADA, bill.id, b("v2"));
    expect(await sync()).toEqual({ added: 0, moved: 0, changed: 0, missing: 0 });
    fs.renameSync(at("Private", "Accounts"), at("Household"));
    fs.renameSync(at("Household", "2026", "bill.txt"), at("Household", "rent.txt"));
    expect(await sync()).toMatchObject({ added: 0, moved: 2, missing: 0 });
    expect(mine(bill.id)).toMatchObject({ name: "rent.txt", folder_id: shared.id, version: 2 });
    expect(text(BEN, bill.id)).toBe("v2");
    expect(text(BEN, bill.id, 1)).toBe("120 euros");
    // Two names exchanged are two items exchanged, not two contents.
    const x = lib.saveFile(ADA, null, "x.txt", b("xx"))!, y = lib.saveFile(ADA, null, "y.txt", b("yyy"))!;
    fs.renameSync(at("x.txt"), at("t")); fs.renameSync(at("y.txt"), at("x.txt")); fs.renameSync(at("t"), at("y.txt"));
    await sync();
    expect([mine(x.id)!.name, mine(y.id)!.name]).toEqual(["y.txt", "x.txt"]);
  });

  test("what is written by hand is taken up, and a stale writer is told", async () => {
    const { bill } = accounts();
    fs.writeFileSync(at("Private", "Accounts", "2026", "bill.txt"), "edited in place");
    const late = lib.replaceContent(BEN, bill.id, b("late"), 1);
    expect(!late.ok && late.error).toBe("changed");
    expect(text(BEN, bill.id)).toBe("edited in place");
    // A program that writes a new file and renames it over: the same item.
    fs.writeFileSync(at("tmp-save"), "saved again"); fs.renameSync(at("tmp-save"), at("Private", "Accounts", "2026", "bill.txt"));
    expect(await sync()).toMatchObject({ added: 0, changed: 1, missing: 0 });
    expect(mine(bill.id)!.version).toBe(3);
    fs.mkdirSync(at("New", "Deep"), { recursive: true }); fs.writeFileSync(at("New", "Deep", "a.pdf"), "x"); fs.writeFileSync(at("New", ".DS_Store"), "x");
    expect(await sync()).toMatchObject({ added: 3 });
  });

  test("what goes is waited for, and another file of its name is not it", async () => {
    const { bill, shared } = accounts();
    const f = at("Private", "Accounts", "2026", "bill.txt"), away = path.join(os.tmpdir(), `away-${process.pid}`);
    fs.renameSync(f, away);
    expect(await sync()).toMatchObject({ missing: 1 });
    expect(mine(bill.id)).toBeUndefined(); expect(text(BEN, bill.id)).toBeNull();
    expect(lib.listTrash(ADA)).toEqual([]);
    db.run(`UPDATE files SET missing_at = datetime('now', '-1 day') WHERE id = ?`, [bill.id]);
    fs.writeFileSync(f, "something else entirely");
    expect(await sync()).toMatchObject({ added: 1 });
    expect(mine(bill.id)).toBeUndefined();
    fs.rmSync(f); fs.renameSync(away, f);
    await sync();
    expect(text(BEN, bill.id)).toBe("120 euros");
    // The whole folder away, a disk unplugged: nothing is concluded.
    const r = root(ADA);
    fs.renameSync(r, `${r}.away`);
    await expect(sync()).rejects.toThrow(lib.LibraryUnavailable);
    expect(() => lib.saveFile(ADA, shared.id, "n.txt", b("n"))).toThrow(lib.LibraryUnavailable);
    expect(fs.existsSync(r)).toBe(false);
    expect((await as(ADA)(`/f/${bill.id}/raw`)).status).toBe(503);
    fs.renameSync(`${r}.away`, r);
    expect(await sync()).toMatchObject({ missing: 0, added: 0 });
  });

  test("INV-ISO-01: a link leads nowhere, and what is one thing stays whole", async () => {
    accounts();
    lib.saveFile(BEN, null, "bens.txt", b("ben's own"));
    fs.symlinkSync(root(BEN), at("ben")); fs.symlinkSync(path.join(root(BEN), "bens.txt"), at("one.txt"));
    fs.mkdirSync(at("code", ".git"), { recursive: true }); fs.writeFileSync(at("code", "main.c"), "x");
    fs.mkdirSync(at("Photos.photoslibrary", "db"), { recursive: true });
    await sync();
    const l = lib.listLibrary(ADA);
    expect(l.files.map((f) => f.name).sort()).toEqual(["bill.txt", "diary.txt"]);
    expect(l.folders.filter((f) => f.whole).map((f) => f.name).sort()).toEqual(["Photos.photoslibrary", "code"]);
    const code = l.folders.find((f) => f.name === "code")!;
    expect(lib.saveFile(ADA, code.id, "x", b("x"))).toBeNull();
    const work = lib.createFolder(ADA, null, "Work")!;
    lib.updateFolder(ADA, code.id, { parent_id: work.id });
    expect(fs.existsSync(at("Work", "code", ".git"))).toBe(true);
  });

  test("a folder handed over goes to its new owner's disk, without its past", () => {
    const { shared } = accounts();
    const trips = lib.createFolder(BEN, null, "Trips")!;
    const f = lib.saveFile(BEN, trips.id, "train.txt", b("55"))!, old = lib.saveFile(BEN, trips.id, "old.txt", b("old"))!;
    lib.replaceContent(BEN, f.id, b("60")); lib.deleteFile(BEN, old.id);
    const sub = lib.createFolder(BEN, trips.id, "Drafts")!, draft = lib.saveFile(BEN, sub.id, "draft.txt", b("draft"))!;
    lib.deleteFile(BEN, draft.id); lib.deleteFolder(BEN, sub.id);
    lib.shareItem(ADA, shared.id, CLEO);
    lib.updateFolder(BEN, trips.id, { parent_id: shared.id });
    // Neither what was thrown away nor what the file held before is given.
    expect(lib.listTrash(ADA)).toEqual([]);
    for (const who of [ADA, CLEO]) {
      expect([text(who, f.id), text(who, f.id, 1), text(who, old.id), text(who, draft.id)]).toEqual(["60", null, null, null]);
      expect(lib.listVersions(who, f.id)).toEqual([]);
      expect(lib.restoreVersion(who, f.id, 1).ok).toBe(false);
    }
    expect(lib.restoreItem(ADA, old.id)).toBe(false);
    // Its former owner still has them, and the bytes never left their disk.
    expect(lib.listTrash(BEN).map((t) => t.name).sort()).toEqual(["Drafts", "old.txt"]);
    expect(text(BEN, f.id, 1)).toBe("55");
    expect(paths(BEN).filter((p) => p.includes("versions")).length).toBe(1);
    expect(lib.restoreItem(BEN, old.id)).toBe(true);
    expect(paths(BEN)).toContain("old.txt");
    // What is written from then on has a past everyone there sees.
    lib.replaceContent(ADA, f.id, b("65"));
    expect(lib.listVersions(CLEO, f.id)!.map((v) => v.version)).toEqual([2]);
    expect(lib.restoreVersion(BEN, f.id, 1).ok).toBe(true);
    expect(text(ADA, f.id)).toBe("55");
    // Gone for good with the file.
    lib.deleteFile(ADA, f.id); lib.emptyTrash(ADA);
    expect(paths(BEN).filter((p) => p.includes("versions"))).toEqual([]);
  });

  test("former contents held by one go when either leaves", async () => {
    const { shared } = accounts();
    const { eraseMember } = await import("../src/services/memberErase");
    const moved = () => {
      const f = lib.saveFile(BEN, null, "n.txt", b("first"))!;
      lib.replaceContent(BEN, f.id, b("second")); lib.updateFile(BEN, f.id, { folder_id: shared.id });
      return f.id;
    };
    const one = moved();
    await eraseMember(BEN, "data");
    expect(db.query(`SELECT 1 FROM file_versions WHERE file_id = ?`).get(one)).toBeNull();
    expect(text(ADA, one)).toBe("second");
    lib.shareItem(ADA, shared.id, BEN);
    // One whose bytes are still where they were kept before each had a folder.
    const early = moved(), kept = db.query(`SELECT storage FROM file_versions WHERE file_id = ?`).get(early) as { storage: string };
    fs.mkdirSync(disk.legacyDir, { recursive: true });
    const at = path.join(disk.legacyDir, kept.storage);
    fs.renameSync(disk.versionPath(BEN, kept.storage), at);
    expect(text(BEN, early, 1)).toBe("first");
    await eraseMember(BEN, "data");
    expect(fs.existsSync(at)).toBe(false);
    lib.shareItem(ADA, shared.id, BEN);
    moved();
    expect(paths(BEN).length).toBe(1);
    await eraseMember(ADA, "data");
    expect(paths(BEN)).toEqual([]);
  });

  test("files kept under opaque names find their place, once", () => {
    fs.mkdirSync(disk.legacyDir, { recursive: true });
    db.run(`INSERT INTO folders (id, user_id, name) VALUES ('fs-old', ?, 'Papers')`, [ADA]);
    for (const [id, trashed] of [["fs-1", null], ["fs-2", null], ["fs-3", "2026-12-20 10:00:00"]] as const) {
      fs.writeFileSync(path.join(disk.legacyDir, `${id}.txt`), id);
      db.run(`INSERT INTO files (id, user_id, folder_id, name, kind, size_bytes, storage, trashed_at) VALUES (?, ?, 'fs-old', 'note.txt', 'text', 4, ?, ?)`, [id, ADA, `${id}.txt`, trashed]);
    }
    expect(lib.settle(ADA)).toBe(4);
    expect(lib.settle(ADA)).toBe(0);
    expect(paths(ADA)).toEqual([".maurice/trash/fs-3/note.txt", "Papers/note (2).txt", "Papers/note.txt"]);
    expect([text(ADA, "fs-1"), text(ADA, "fs-2"), text(ADA, "fs-3")]).toEqual(["fs-1", "fs-2", "fs-3"]);
    expect(fs.existsSync(path.join(disk.legacyDir, "fs-1.txt"))).toBe(false);
  });

  test("Maurice sorts many at once, and takes it back", async () => {
    const run = (name: string, input: any) => runFileTool(name, input, { memberId: ADA, provider: "ollama", alone: true });
    fs.mkdirSync(at("Mess", "old", "older"), { recursive: true });
    for (let i = 0; i < 30; i++) fs.writeFileSync(at("Mess", "old", i % 2 ? "older" : ".", `s${i}.${i % 3 ? "pdf" : "csv"}`), `n${i % 10}`);
    await sync();
    const before = paths(ADA);
    const o = (await run("browse_files", { overview: true })).text;
    expect(o).toContain("30 file(s) in 3 folder(s)"); expect(o).toContain("pdf 20, csv 10");
    const d = (await run("duplicate_files", {})).text;
    expect(d).toContain("10 group(s) of copies");
    const mess = lib.listLibrary(ADA).folders.find((f) => f.name === "Mess")!;
    const r = await run("arrange_files", { steps: [
      { do: "new_folder", name: "PDF", as: "p" }, { do: "new_folder", name: "pdf", as: "q" }, { do: "new_folder", name: "Tables", as: "t" },
      { do: "move_all", in: mess.id, deep: true, types: ["pdf"], to: "p" }, { do: "move_all", in: mess.id, deep: true, types: [".csv"], to: "t" },
      { do: "clear_empty", id: mess.id },
    ] });
    expect(r.text).toContain("20 file(s) moved"); expect(r.text).toContain("1 empty folder(s)");
    expect(paths(ADA).filter((p) => p.startsWith("PDF/")).length).toBe(20);
    expect(fs.existsSync(at("Mess"))).toBe(false);
    const [batch] = listBatches(ADA);
    expect(undoBatch(BEN, batch!.id)).toBeNull();
    expect((await run("arrange_files", { undo: batch!.id })).text).toContain("33 change(s) taken back.");
    expect(paths(ADA)).toEqual(before);
    expect(lib.listLibrary(ADA).folders.map((f) => f.name).sort()).toEqual(["Mess", "old", "older"]);
    expect(undoBatch(ADA, batch!.id)).toBeNull();
  });

  test("a move renames too, and the last calls are undone without their numbers", async () => {
    const run = (input: any) => runFileTool("arrange_files", input, { memberId: ADA, provider: "ollama", alone: true });
    const one = lib.saveFile(ADA, null, "scan.pdf", b("one")), two = lib.saveFile(ADA, null, "scan2.pdf", b("two"));
    const before = paths(ADA);
    const r = await run({ steps: [
      { do: "new_folder", name: "Invoices", as: "i" },
      { do: "move", id: one!.id, to: "i", name: "2026-11 Print.pdf" }, { do: "rename", id: two!.id, to: "i", name: "2026-11 Print.pdf" },
    ] });
    expect(r.text).toContain('"scan.pdf" moved to "Invoices", renamed "2026-11 Print.pdf"');
    expect(r.text).toContain('as "2026-11 Print (2).pdf": the name asked for was taken there');
    expect(paths(ADA)).toEqual(expect.arrayContaining(["Invoices/2026-11 Print.pdf", "Invoices/2026-11 Print (2).pdf"]));
    await run({ steps: [{ do: "rename", id: one!.id, name: "first.pdf" }] });
    const [, first] = listBatches(ADA);
    const wrong = await run({ undo: "no-such" });
    expect(wrong.isError).toBe(true); expect(wrong.text).toContain(first!.id);
    expect((await run({ undo: "last" })).text).toContain(first!.id);
    expect(paths(ADA)).toContain("Invoices/2026-11 Print.pdf");
    expect((await run({ undo: "last" })).text).toContain("3 change(s) taken back.");
    expect(paths(ADA)).toEqual(before);
    // One request, two calls: one arrangement. A path is a place, not a name.
    const turn = {}, inTurn = (input: any) => runFileTool("arrange_files", input, { memberId: ADA, provider: "ollama", alone: true, turn });
    const acc = lib.createFolder(ADA, null, "Accounts")!; lib.shareItem(ADA, acc.id, BEN);
    const inside = lib.saveFile(ADA, acc.id, "in.pdf", b("in"))!;
    const start = paths(ADA), known = listBatches(ADA).length;
    expect((await inTurn({ steps: [{ do: "new_folder", name: "accounts/2026/Sales", as: "s" }, { do: "move", id: one!.id, to: "s", visible_to_others: true }] })).text).toContain('in "Accounts / 2026"');
    expect(paths(ADA)).toContain("Accounts/2026/Sales/scan.pdf");
    expect((await inTurn({ steps: [{ do: "move", id: inside.id, to: "root" }] })).text).toContain("can no longer see it");
    expect(listBatches(ADA).length).toBe(known + 1);
    expect((await run({ undo: "last" })).data).toBeTruthy();
    expect(paths(ADA)).toEqual(start);
  });

  test("a place of one's own: worked in from both sides, and theirs when they leave", async () => {
    const { erase, withoutPlaced, watch, dir } = { erase: await import("../src/services/memberErase"), withoutPlaced: (await import("../src/services/archive")).withoutPlaced, watch: await import("../src/services/libraryWatch"), dir: fs.mkdtempSync(path.join(os.tmpdir(), "place-")) };
    fs.writeFileSync(path.join(dir, "already.txt"), "there before");
    disk.openRoot(dir, ADA);
    db.run(`INSERT INTO library_places (member_id, dir) VALUES (?, ?)`, [ADA, dir]);
    process.env.MAURICE_FILES_QUOTA_BYTES = "4"; // the disk's room counts there, not the household's
    lib.saveFile(ADA, null, "sent.txt", b("from the app"));
    lib.saveFile(BEN, null, "b", b("b"));
    await watch.lookAtAll();
    expect(lib.listLibrary(ADA).files.map((f) => f.name)).toEqual(["already.txt", "sent.txt"]);
    lib.replaceContent(ADA, lib.listLibrary(ADA).files[1]!.id, b("again"));
    // The household's archive leaves it out, index included; the others stay.
    const copy = path.join(os.tmpdir(), `snap-${process.pid}.db`);
    fs.rmSync(copy, { force: true });
    db.run("VACUUM INTO ?", [copy]);
    withoutPlaced(copy);
    const { Database } = await import("bun:sqlite");
    const d = new Database(copy, { readonly: true });
    expect(d.query(`SELECT DISTINCT user_id FROM files WHERE user_id LIKE 'fs-%'`).all()).toEqual([{ user_id: BEN }]);
    d.close(); fs.rmSync(copy);
    const bens = root(BEN);
    await erase.eraseMember(ADA, "data"); await erase.eraseMember(BEN, "data");
    expect(fs.readdirSync(dir).sort()).toEqual(["already.txt", "sent.txt"]);
    expect(fs.existsSync(bens)).toBe(false);
    fs.rmSync(dir, { recursive: true });
  });
});
