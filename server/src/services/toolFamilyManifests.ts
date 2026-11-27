// What a tool folder says about itself.
//
// The server knows the tools this repository ships: their names, their place
// in the picker, what a conversation of several may hold of them
// (toolFamilies.ts). A tool somebody adds on their own machine — a folder
// dropped under tools/, found by the gateway at runtime — is not named
// anywhere in this code. It describes itself instead, in a `family.json` at
// the root of its folder:
//
//   { "title": "Calendar", "icon": "calendar",
//     "blurb": "Events and calendar tasks.", "rooms": "own_choice" }
//
// `rooms` says what a conversation of several may hold of it:
//   "never"       never held in a room (it reads one member's whole private
//                 store, and cannot tell who else is listening);
//   "own_choice"  held by a turn only when the member the turn runs for
//                 switched the family on themselves, in that conversation;
//   "shared"      belongs to nobody in particular: held like the web.
//
// A folder with no manifest, or a manifest that does not parse, is a family
// the server knows nothing about: it gets a default title and icon, and
// "never" — the closed answer — in a room.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export type RoomRule = "never" | "own_choice" | "shared";
export type DeclaredFamily = { title: string; icon: string; blurb: string; rooms: RoomRule };

const ROOM_RULES: RoomRule[] = ["never", "own_choice", "shared"];

/** Where the tool folders are: beside server/, as in the checkout and the image. */
export function toolsDir(): string {
  return process.env.MAURICE_TOOLS_DIR || join(import.meta.dir, "..", "..", "..", "tools");
}

/** One manifest, checked: null when it is absent or not what the format says. */
export function readManifest(file: string): DeclaredFamily | null {
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null);
    const title = text(raw?.title, 40);
    // An SF Symbol name: letters, digits and dots.
    const icon = typeof raw?.icon === "string" && /^[a-z0-9.]{1,60}$/.test(raw.icon) ? raw.icon : null;
    if (!title || !icon || !ROOM_RULES.includes(raw?.rooms)) return null;
    return { title, icon, blurb: text(raw?.blurb, 200) ?? "", rooms: raw.rooms };
  } catch {
    return null;
  }
}

let cache: { dir: string; families: Record<string, DeclaredFamily> } | null = null;

/** Every family that declares itself, by its folder name — the gateway's
 *  prefix for its tools. Read once: a tool folder is added with a restart. */
export function declaredFamilies(): Record<string, DeclaredFamily> {
  const dir = toolsDir();
  if (cache?.dir === dir) return cache.families;
  const families: Record<string, DeclaredFamily> = {};
  try {
    for (const entry of readdirSync(dir)) {
      // `x_` is the prefix of a member's own servers (memberTools.ts): a tool
      // folder does not get to pass for one.
      if (!/^[a-z][a-z0-9_]*$/.test(entry) || entry.startsWith("x_")) continue;
      const manifest = readManifest(join(dir, entry, "family.json"));
      if (manifest) families[entry] = manifest;
    }
  } catch {
    // no tools folder beside the server: nothing declares itself
  }
  cache = { dir, families };
  return families;
}

/** Forget what was read — for a test that writes manifests of its own. */
export function resetDeclaredFamilies(): void {
  cache = null;
}
