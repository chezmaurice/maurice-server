/**
 * The server's log names things by id, not by what members wrote.
 *
 * A log line is read by whoever runs the household — on a hosted household,
 * the operator, through a look written in the members' register. It says which
 * member, which conversation, which domain, how many: never a conversation's
 * title, a domain's name, a mail address, an article or what a model proposed
 * to call a group. This walks the server's sources for log calls that
 * interpolate such a value.
 */
import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "..");
const DIRS = ["src", "data-api", "lib"];

function* sources(dir: string): Generator<string> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "node_modules") yield* sources(p); }
    else if (/\.(ts|tsx)$/.test(e.name)) yield p;
  }
}

/** Values that carry what a member wrote, or who they write to. */
const CONTENT = /\$\{[^}]*(\.title|\btitle\b|\.address\b|\.subject\b|\.display_name\b|\.slug\b|\bslug\b|named\.name|domain\.name|\bd\.name\b|into\.name|drop\.name|hit\.name|ctx\.name|split_hint)[^}]*\}/;

test("no log line interpolates a title, a domain's name, an address or a slug", () => {
  const found: string[] = [];
  for (const dir of DIRS) {
    const abs = path.join(ROOT, dir);
    if (!fs.existsSync(abs)) continue;
    for (const file of sources(abs)) {
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((line, i) => {
        // The call and the line after it: a template often starts on the next.
        const call = /console\.(log|warn|error|info)\(/.test(line) ? line + (lines[i + 1] ?? "") : "";
        if (call && CONTENT.test(call)) found.push(`${path.relative(ROOT, file)}:${i + 1}`);
      });
    }
  }
  expect(found).toEqual([]);
});
