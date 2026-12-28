// A second wall around an action's process, held by the system: should a flaw
// in the interpreter or in SQLite let a program out, it finds no network, no
// other program to start, and no file but the ones below. macOS only, for now:
// elsewhere the interpreter is the only wall, besides the container's own.
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const SANDBOX = "/usr/bin/sandbox-exec";
const PROFILE = `(version 1)
(deny default)
(allow process-exec (literal (param "BUN")))
(allow signal (target self))
(allow sysctl-read)
(allow file-read-metadata)
(allow file-read* (literal "/") (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom")
  (subpath "/usr/lib") (subpath "/System/Library") (subpath "/private/var/db/dyld")
  (literal "/private/etc/localtime") (subpath "/private/var/db/timezone") (subpath "/usr/share/icu")
  (literal (param "BUN")) (subpath (param "HERE")) (subpath (param "MODULES")) (literal (param "FROM")))
(allow file-write* (require-all (literal (param "TO")) (vnode-type REGULAR-FILE)))`;
/** The names in the folders above, and nothing of what they hold: Bun looks for its modules from the top. */
const above = (dir: string): string[] => (dirname(dir) === dir ? [] : [dirname(dir), ...above(dirname(dir))]);

/** Where it is, the links above it followed and never itself. */
const placed = (path: string) => join(realpathSync(dirname(path)), basename(path));

/** The command that starts the runner, which reads its database at `from` and writes the new one at `to`. */
export function confined(runner: string, args: string[], database: { from: string | null; to: string }): string[] {
  const bun = realpathSync(process.execPath), here = realpathSync(dirname(runner)), run = [bun, "--smol", "--no-install", join(here, basename(runner)), ...args];
  if (process.platform !== "darwin" || !existsSync(SANDBOX)) return run;
  if (database.from && !lstatSync(database.from).isFile()) throw new Error("this project's database is not a file");
  const given = {
    BUN: bun, HERE: here, MODULES: realpathSync(join(here, "../../../node_modules")),
    FROM: database.from ? placed(database.from) : "/dev/null", TO: placed(database.to),
  };
  const up = Object.fromEntries(above(here).map((dir, i) => [`UP${i}`, dir]));
  const profile = `${PROFILE}\n(allow file-read-data ${Object.keys(up).map((k) => `(literal (param "${k}"))`).join(" ")})`;
  return [SANDBOX, ...Object.entries({ ...given, ...up }).flatMap(([k, v]) => ["-D", `${k}=${v}`]), "-p", profile, ...run];
}
