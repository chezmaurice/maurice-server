/**
 * INV-ISO-01: a member's folders and files are theirs. A folder or a file is
 * only ever put inside a folder of its own member — placed in someone else's,
 * it would be carried off when that folder is deleted, by someone who never
 * saw it. And the quota the library shows is applied: a member cannot fill
 * the household's disk through it.
 */
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.MAURICE_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), "maurice-files-"));
process.env.MAURICE_FILES_QUOTA_BYTES = "64";

const db = (await import("../src/db")).default;
const files = await import("../src/services/files");

const ADA = "files-lib-ada", BEN = "files-lib-ben";
for (const id of [ADA, BEN]) db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, id]);
afterAll(() => { delete process.env.MAURICE_FILES_QUOTA_BYTES; for (const id of [ADA, BEN]) { for (const f of files.listLibrary(id).files) files.deleteFile(id, f.id); db.run(`DELETE FROM users WHERE id = ?`, [id]); } });

const bytes = (n: number) => Buffer.alloc(n, 1);

describe("INV-ISO-01: a folder or a file goes into one's own folders only", () => {
  test("nothing is created or moved into another member's folder", () => {
    const adas = files.createFolder(ADA, null, "Ada's")!;
    const bens = files.createFolder(BEN, null, "Ben's")!;

    expect(files.createFolder(BEN, adas.id, "inside Ada's")).toBeNull();
    expect(files.saveFile(BEN, adas.id, "note.txt", bytes(4))).toBeNull();
    expect(files.updateFolder(BEN, bens.id, { parent_id: adas.id })).toBeNull();
    const own = files.saveFile(BEN, bens.id, "mine.txt", bytes(4))!;
    expect(files.updateFile(BEN, own.id, { folder_id: adas.id })).toBeNull();

    // Ada's folder holds nothing of Ben's; deleting it takes nothing of his.
    files.deleteFolder(ADA, adas.id);
    const left = files.listLibrary(BEN);
    expect(left.folders.map((f) => f.name)).toEqual(["Ben's"]);
    expect(left.files.map((f) => f.name)).toEqual(["mine.txt"]);
    // A folder that does not exist is nobody's.
    expect(files.createFolder(BEN, "no-such-folder", "x")).toBeNull();
    files.deleteFolder(BEN, bens.id);
  });

  test("a folder is not moved into itself or into one of its own", () => {
    const a = files.createFolder(ADA, null, "a")!;
    const b = files.createFolder(ADA, a.id, "b")!;
    expect(files.updateFolder(ADA, a.id, { parent_id: a.id })).toBeNull();
    expect(files.updateFolder(ADA, a.id, { parent_id: b.id })).toBeNull();
    // Moving within one's own tree still works.
    const c = files.createFolder(ADA, null, "c")!;
    expect(files.updateFolder(ADA, b.id, { parent_id: c.id })?.parent_id).toBe(c.id);
    files.deleteFolder(ADA, a.id);
    files.deleteFolder(ADA, c.id);
  });
});

describe("the quota the library shows is the one it applies", () => {
  test("a file that would pass it is refused, and nothing is written", () => {
    expect(files.listLibrary(ADA).summary.quota_bytes).toBe(64);
    const first = files.saveFile(ADA, null, "a.bin", bytes(40))!;
    expect(() => files.saveFile(ADA, null, "b.bin", bytes(40))).toThrow(files.QuotaExceeded);
    expect(files.listLibrary(ADA).files.map((f) => f.name)).toEqual(["a.bin"]);
    // Another member's use does not count against hers, nor hers against theirs.
    expect(files.saveFile(BEN, null, "c.bin", bytes(40))).not.toBeNull();
    // Room freed is room again.
    files.deleteFile(ADA, first.id);
    expect(files.saveFile(ADA, null, "b.bin", bytes(40))).not.toBeNull();
  });
});
