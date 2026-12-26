// The same file kept twice: which one stays, what may go, and the tag that
// says so in the Finder.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";

process.env.MAURICE_DATA_DIR ||= mkdtempSync(path.join(tmpdir(), "maurice-copies-"));
const db = (await import("../src/db")).default;
const lib = await import("../src/services/files");
const disk = await import("../src/services/libraryDisk");
const C = await import("../src/services/copies");
const { default: routes } = await import("../src/routes/files");
const { Hono } = await import("hono");

const ADA = "fc-ada", BEN = "fc-ben";
const places: string[] = [];
const wipe = () => {
  for (const id of [ADA, BEN]) { const l = disk.libraryOf(id); if (l) fs.rmSync(l.root, { recursive: true, force: true }); disk.forgetRoot(id); db.run(`DELETE FROM users WHERE id = ?`, [id]); }
  for (const p of places.splice(0)) fs.rmSync(p, { recursive: true, force: true });
};
beforeEach(() => { wipe(); for (const id of [ADA, BEN]) db.run(`INSERT INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, id]); });
afterAll(wipe);
const b = (s: string) => Buffer.from(s);
const folder = (name: string, up: string | null = null) => lib.createFolder(ADA, up, name)!.id;
const file = (up: string | null, name: string, text: string) => lib.saveFile(ADA, up, name, b(text))!.id;
const names = () => lib.listLibrary(ADA).files.map((f) => f.name).sort();

describe("which one stays", () => {
  test("only what is the same byte for byte; nothing for an empty file", async () => {
    const box = folder("Factures");
    const kept = file(box, "a.txt", "same"), loose = file(null, "b.txt", "same");
    file(null, "c.txt", "diff"); file(null, "d.txt", ""); file(null, "e.txt", "");
    const { groups, folders, pending } = await C.copiesOf(ADA);
    expect(groups).toMatchObject([{ keep: kept, spare: [loose], all: false }]);
    expect({ folders, pending }).toEqual({ folders: [], pending: 0 });
    expect((await C.copiesOf(BEN)).groups).toEqual([]);
  });

  test("a name or a folder that says copy is the lesser one", async () => {
    const box = folder("Factures"), old = folder("Sauvegarde"), deep = folder("2024", old);
    const kept = file(box, "a.txt", "same");
    const others = [file(box, "a copie.txt", "same"), file(box, "a (1).txt", "same"), file(deep, "a.txt", "same")];
    const g = (await C.copiesOf(ADA)).groups[0]!;
    expect(g.keep).toBe(kept);
    expect([...g.spare].sort()).toEqual(others.sort());
  });

  test("two folders with the same things in them: one is spare as a whole", async () => {
    const one = folder("Banque"), two = folder("Banque bis"), in1 = folder("2023", one), in2 = folder("2023", two);
    for (const i of [1, 2, 3]) { file(in1, `${i}.txt`, `n${i}`); file(in2, `${i}.txt`, `n${i}`); }
    let c = await C.copiesOf(ADA);
    expect(c.folders.map((f) => [f.id, f.files.length])).toEqual([[two, 3]]);
    // One thing of its own in it, and it is not spare any more.
    file(two, "seul.txt", "only here");
    c = await C.copiesOf(ADA);
    expect(c.folders.map((f) => f.id)).toEqual([in2]);
    // Nor is one that holds what the library does not list.
    fs.writeFileSync(path.join(disk.rootOf(ADA), "Banque bis", "2023", ".notes"), "x");
    expect((await C.copiesOf(ADA)).folders).toEqual([]);
  });

  test("left alone: closed folders, and what others see or something uses", async () => {
    const box = folder("A"), shut = folder("Fermé"), open = folder("Partagé");
    file(box, "a.txt", "one"); file(shut, "a.txt", "one");
    lib.setPrivate(ADA, shut, true);
    expect((await C.copiesOf(ADA)).groups).toEqual([]);
    const s = file(open, "b.txt", "two"), mine = file(box, "b.txt", "two");
    lib.shareItem(ADA, open, BEN);
    expect((await C.copiesOf(ADA)).groups).toMatchObject([{ keep: s, spare: [mine] }]);
    // The member would rather keep the other: the shared one is not offered for all that.
    const hash = (await C.copiesOf(ADA)).groups[0]!.hash;
    await C.chooseCopy(ADA, hash, { keep: mine });
    expect((await C.copiesOf(ADA)).groups).toEqual([]);
    await C.chooseCopy(ADA, hash, {});
    db.run(`INSERT INTO projects (id, member_id, name, goal, instructions, state, context_json) VALUES ('fc-p', ?, 'P', '', '', 'active', ?)`, [ADA, JSON.stringify([{ type: "file", id: mine }])]);
    expect((await C.copiesOf(ADA)).groups).toEqual([]);
  });

  test("the same content under another number is a doubt, not a copy", async () => {
    for (const [a, b] of [["27.pdf", "28.pdf"], ["Facture 2024-03.pdf", "Facture 2024-04.pdf"]]) expect([a, C.otherNumber(a!, b!)]).toEqual([a, true]);
    for (const [a, b] of [["a.pdf", "a (1).pdf"], ["27.pdf", "27 copie 2.pdf"], ["27.pdf", "027.pdf"], ["OVH.pdf", "facture_12.pdf"], ["scan 3.pdf", "scan 3.pdf"]]) expect([a, b, C.otherNumber(a!, b!)]).toEqual([a, b, false]);
    const now = folder("Extraits"), old = folder("Extraits old");
    const k = file(now, "27.txt", "same"), wrong = file(now, "28.txt", "same"), copy = file(old, "EX-27.txt", "same");
    const g = (await C.copiesOf(ADA)).groups[0]!;
    expect(g).toMatchObject({ keep: k, doubt: [wrong] });
    expect([...g.spare].sort()).toEqual([wrong, copy].sort());
    // A folder that holds one is not spare as a whole.
    file(old, "x.txt", "x"); file(now, "x.txt", "x"); file(old, "EX-28.txt", "same");
    expect((await C.copiesOf(ADA)).folders).toEqual([]);
    // Told to, it goes like the others.
    expect(await C.trashCopies(ADA, [wrong])).toEqual({ trashed: 1, left: 0 });
  });

  test("the member's word: another one, all of them, or neither any more", async () => {
    const x = file(folder("A"), "a.txt", "same"), y = file(folder("B"), "a.txt", "same");
    const g = (await C.copiesOf(ADA)).groups[0]!;
    expect(g.keep).toBe(x);
    expect(await C.chooseCopy(ADA, g.hash, { keep: y })).toBe(true);
    expect((await C.copiesOf(ADA)).groups[0]).toMatchObject({ keep: y, spare: [x] });
    expect(await C.chooseCopy(ADA, g.hash, { all: true })).toBe(true);
    expect((await C.copiesOf(ADA)).groups[0]).toMatchObject({ all: true, spare: [] });
    await C.chooseCopy(ADA, g.hash, {});
    expect((await C.copiesOf(ADA)).groups[0]!.keep).toBe(x);
    expect(await C.chooseCopy(ADA, g.hash, { keep: "fc-nobody" })).toBe(false);
    expect(await C.chooseCopy(BEN, g.hash, { all: true })).toBe(false);
  });
});

describe("to the trash", () => {
  test("only what is spare goes, a whole folder as one thing, and it comes back", async () => {
    const one = folder("Banque"), two = folder("Banque bis");
    for (const i of [1, 2]) { file(one, `${i}.txt`, `n${i}`); file(two, `${i}.txt`, `n${i}`); }
    const c = await C.copiesOf(ADA), keep = c.groups.map((g) => g.keep);
    expect(await C.trashCopies(ADA, keep)).toEqual({ trashed: 0, left: 2 });
    expect(await C.trashCopies(BEN, c.groups.flatMap((g) => g.spare))).toEqual({ trashed: 0, left: 2 });
    expect(await C.trashCopies(ADA, c.groups.flatMap((g) => g.spare))).toEqual({ trashed: 2, left: 0 });
    expect(names()).toEqual(["1.txt", "2.txt"]);
    expect(lib.listTrash(ADA).map((t) => [t.kind, t.id])).toEqual([["folder", two]]);
    lib.restoreItem(ADA, two);
    expect(names()).toHaveLength(4);
  });

  test("the last one never goes, even when its look on the disk has not moved", async () => {
    const x = file(folder("A"), "a.txt", "same"), y = file(folder("B"), "a.txt", "same");
    expect((await C.copiesOf(ADA)).groups[0]!.spare).toEqual([y]);
    // Rewritten with its size and its time as they were.
    const at = path.join(disk.rootOf(ADA), "A", "a.txt"), was = fs.statSync(at);
    fs.writeFileSync(at, "diff"); fs.utimesSync(at, was.atime, was.mtime);
    db.run(`UPDATE files SET mtime = ? WHERE id = ?`, [Math.round(fs.statSync(at).mtimeMs), x]);
    db.run(`UPDATE files SET hash = size_bytes || ':' || mtime || ':' || substr(hash, -64) WHERE id = ?`, [x]);
    expect(await C.trashCopies(ADA, [y])).toEqual({ trashed: 0, left: 1 });
    expect(names()).toHaveLength(2);
  });

  test("the routes: a member's own, and a list of ids only", async () => {
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("userId" as never, c.req.header("x-user") as never); return next(); });
    app.route("/f", routes);
    const as = (who: string, m: string, u: string, body?: unknown) => app.request(`/f${u}`, { method: m, headers: { "x-user": who, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    file(folder("A"), "a.txt", "same"); const y = file(folder("B"), "a.txt", "same");
    const seen = await (await as(ADA, "GET", "/copies")).json() as any;
    expect(seen).toMatchObject({ groups: [{ spare: [y] }], label: null, place: null });
    expect((await as(BEN, "PUT", `/copies/${seen.groups[0].hash}`, { all: true })).status).toBe(404);
    expect((await as(ADA, "POST", "/copies/trash", {})).status).toBe(400);
    expect(await (await as(ADA, "POST", "/copies/trash", { files: [y] })).json()).toEqual({ trashed: 1, left: 0 });
  });
});

describe.skipIf(process.platform !== "darwin")("in the Finder", () => {
  const place = () => {
    const dir = fs.realpathSync(mkdtempSync(path.join(tmpdir(), "maurice-finder-")));
    places.push(dir);
    disk.openRoot(dir, ADA);
    db.run(`INSERT INTO library_places (member_id, dir) VALUES (?, ?)`, [ADA, dir]);
    disk.forgetRoot(ADA);
    return dir;
  };
  const LABEL = C.labelFor(ADA), tagsAt = async (p: string) => (await C.finderTags(p))!.map((t) => t.split("\n")[0]);

  test("spare ones are tagged, and the last one left is not", async () => {
    const dir = place();
    const x = file(folder("A"), "a.txt", "same"), y = file(folder("B"), "a.txt", "same");
    const [ax, ay] = [path.join(dir, "A", "a.txt"), path.join(dir, "B", "a.txt")];
    Bun.spawnSync(["/usr/bin/xattr", "-w", "com.apple.metadata:_kMDItemUserTags", `<plist version="1.0"><array><string>Perso\n4</string></array></plist>`, ay]);
    const time = fs.statSync(ay).mtimeMs;
    expect(await C.copiesOf(ADA)).toMatchObject({ label: LABEL, place: { root: dir } });
    await C.refreshLabels(ADA);
    expect(await tagsAt(ax)).toEqual([]);
    expect(await tagsAt(ay)).toEqual(["Perso", LABEL]);
    expect(fs.statSync(ay).mtimeMs).toBe(time);
    // The kept one is thrown away by hand: the other is the last.
    fs.rmSync(ax);
    await lib.syncLibrary(ADA); await C.refreshLabels(ADA);
    expect(await tagsAt(ay)).toEqual(["Perso"]);
    expect([x, y]).toHaveLength(2);
  });

  test("a whole folder carries it once; a tag taken off by hand stays off", async () => {
    const dir = place();
    const one = folder("Banque"), two = folder("Banque bis");
    for (const i of [1, 2]) { file(one, `${i}.txt`, `n${i}`); file(two, `${i}.txt`, `n${i}`); }
    await C.refreshLabels(ADA);
    const at = path.join(dir, "Banque bis");
    expect(await tagsAt(at)).toEqual([LABEL]);
    expect(await tagsAt(path.join(at, "1.txt"))).toEqual([]);
    Bun.spawnSync(["/usr/bin/xattr", "-d", "com.apple.metadata:_kMDItemUserTags", at]);
    await C.refreshLabels(ADA);
    expect(await tagsAt(at)).toEqual([]);
  });

  test("one that is trashed here comes back without it when it is the last", async () => {
    const dir = place();
    const x = file(folder("A"), "a.txt", "same"), y = file(folder("B"), "a.txt", "same");
    await C.refreshLabels(ADA);
    await C.trashCopies(ADA, [y]); await C.refreshLabels(ADA);
    lib.deleteFile(ADA, x); lib.restoreItem(ADA, y);
    expect(await tagsAt(path.join(dir, "B", "a.txt"))).toEqual([]);
  });
});
