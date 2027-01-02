// The process an action's program runs in, one per call (index.ts starts it).
//
// The program is not run by Bun: it is interpreted by QuickJS, compiled to
// WebAssembly, which has no disk, no network, no process and no clock but the
// date. All it can reach is `callTool`, answered by the server over this
// process's channel, and `db`, the project's database (database.ts): SQLite in
// WebAssembly too, over a copy in memory. The process apart is for what an interpreter cannot
// promise — a program that never yields is killed with it, and so is one that
// takes more memory than the whole process is allowed (guard.ts).
import { readFileSync, writeFileSync } from "node:fs";
import { getQuickJS, type QuickJSHandle } from "quickjs-emscripten";
// @ts-ignore no types are published with it
import initSql from "sql.js";
import { takeOutRows, trace, type Traced } from "./authors.ts";

export interface Job { modules: Record<string, string>; context: { today: string; locale: string; member: string; input: unknown; scheduled?: boolean }; database: { from: string | null; to: string }; /** What is kept for whoever runs it alone, beside what the project shares. */ own?: { from: string | null; to: string }; /** Whose each row is matters: some of its people are not its owner. */ trace?: boolean; /** No program then: these rows are taken out of the database. */ erase?: Record<string, string[]> }
/** What its tables became, and which rows are new, moved or gone (authors.ts). */
export interface Left { tables: boolean; rows: Traced }
const NONE: Traced = { fresh: [], moved: [], reworded: [], gone: [] };
const ERASED = JSON.stringify({ content: [{ type: "text", text: "done" }] });
export type FromRunner = { ready: true } | { call: number; name: string; args: string } | { done: string; database?: Left; own?: true } | { failed: string };
export type ToRunner = { job: Job } | { answer: number; value?: string; error?: string };

/** What the whole household may take, or null: a container's ceiling. */
function ceiling(): number | null {
  if (process.platform !== "linux") return null;
  try { const n = Number(readFileSync("/sys/fs/cgroup/memory.max", "utf8")); return n > 0 ? n : null; } catch { return null; }
}
/** What an action's process may take of it. A hosted household has one gigabyte
 *  for everything: an action allowed as much would have the system stop
 *  something to make room, and that could be Maurice. */
export const share = (all: number | null): number => (all === null ? 1 << 30 : Math.min(1 << 30, Math.max(384 << 20, Math.floor(all * 0.4))));

const MEMORY = 512 << 20, STACK = 1 << 20, DATABASE = 50 << 20, ROWS = 100_000;
/** What SQLite may take, what one query may answer, and the process in all. */
const SQLITE = 256 << 20, ANSWERED = 64_000_000, PROCESS = share(ceiling());
/** What a program may ask of the server in one run: of the project a call at a
 *  time, of the tools beyond it a few at once. */
const CALLS = 500, AT_ONCE = 4, ASKED = 32_000_000, RESULT = 400_000;
const send = (m: FromRunner) => process.send!(m);

const MAIN = `import action from "./action.js";
const { today, locale, member, input, scheduled } = JSON.parse(__context);
const ask = async (name, args) => JSON.parse(await __call(String(name), JSON.stringify(args) ?? "{}"));
// Many files are asked for a thousand at a time: the server waits on none of them for long.
const callTool = async (name, args = {}) => {
  if (name !== "project_read" || !(args?.ids?.length > 1000)) return ask(name, args);
  const files = [];
  for (let i = 0; i < args.ids.length; i += 1000) files.push(...(await ask(name, { ids: args.ids.slice(i, i + 1000) })).files);
  return { files };
};
const sql = (own, one, text, params = []) => { const r = JSON.parse(__sql(own, one, String(text), JSON.stringify(params) ?? "[]")); if (r.error) throw new Error((own ? "own: " : "db: ") + r.error); return r.ok; };
const base = (own) => ({ query: (text, params) => sql(own, false, text, params), run: (text, params) => sql(own, true, text, params) });
const db = base(false), own = base(true);
if (typeof action !== "function") throw new Error("action.js must export a function by default");
globalThis.__result = Promise.resolve(action({ input, db, own, callTool, today, locale, member, scheduled })).then((r) => JSON.stringify(r) ?? "null");`;

/** The database, opened when it is first asked for. */
async function database(at: Job["database"], tracing: boolean) {
  const SQL = await initSql(), was = at.from ? new Uint8Array(readFileSync(at.from)) : null;
  const schema = (d: any) => JSON.stringify(d.exec("SELECT type, name, sql FROM sqlite_master ORDER BY type, name"));
  let d: any = null, tables = "";
  const inserted = new Set<string>();
  const open = () => {
    if (d) return d;
    d = new SQL.Database(was ?? undefined);
    d.run(`PRAGMA foreign_keys = ON`);
    d.run(`PRAGMA secure_delete = ON`); // what is taken out is not left readable in the file
    d.run(`PRAGMA hard_heap_limit = ${SQLITE}`); // cannot be raised again
    d.run(`PRAGMA max_page_count = ${DATABASE / 4096}`);
    tables = schema(d);
    if (tracing) d.updateHook((op: string, _: string, table: string, row: number | bigint) => { if (op === "insert") inserted.add(`${table}\0${row}`); });
    return d;
  };
  return {
    ask(change: boolean, text: string, params: unknown): unknown {
      const base = open();
      // It decides what is left of an erased row in the file: not the program's to change.
      if (/secure_delete/i.test(text)) throw new Error("secure_delete cannot be changed");
      if (params === null || typeof params !== "object") throw new Error("the parameters are a list, or an object of names");
      const flat = (v: unknown) => (typeof v === "boolean" ? Number(v) : v === undefined ? null : v);
      const given = Array.isArray(params) ? params.map(flat) : Object.fromEntries(Object.entries(params).map(([k, v]) => [/^[:@$]/.test(k) ? k : `:${k}`, flat(v)]));
      for (const v of Object.values(given)) if (v !== null && typeof v === "object") throw new Error("a value is a text, a number, true, false or null; JSON.stringify the rest");
      if (change && !Object.keys(given).length) base.exec(text);
      else if (change) base.run(text, given);
      else {
        const s = base.prepare(text), rows: unknown[] = [];
        let size = 0;
        try {
          s.bind(given);
          while (s.step()) {
            const r = s.getAsObject();
            if (rows.push(r) > ROWS) throw new Error(`more than ${ROWS} rows; ask for fewer`);
            for (const v of Object.values(r) as any[]) size += v?.length ?? 8;
            if (size > ANSWERED) throw new Error("too much in one answer; ask for less");
          }
        } finally { s.free(); }
        return rows;
      }
      return { changes: base.getRowsModified(), lastId: base.exec("SELECT last_insert_rowid()")[0].values[0][0] };
    },
    erase(rows: Record<string, string[]>): void { takeOutRows(open(), rows); },
    /** What it became, written out; null when nothing changed. */
    leave(): Left | null {
      if (!d) return null;
      const changed = schema(d) !== tables, now: Uint8Array = d.export();
      if (now.length > DATABASE) throw new Error(`the database is too large (${DATABASE >> 20} MB at most)`);
      if (was ? Buffer.compare(now, was) === 0 : !now.length || (!changed && now.length <= 4096)) return null;
      let rows = NONE;
      if (tracing) {
        d.close();
        const old = was ? new SQL.Database(was) : null, after = new SQL.Database(now);
        rows = trace(old, after, inserted);
        old?.close(); after.close();
      }
      writeFileSync(at.to, now, { mode: 0o600 });
      return { tables: changed, rows };
    },
  };
}

async function run(job: Job, answers: Map<number, (m: Extract<ToRunner, { answer: number }>) => void>): Promise<{ done: string; database?: Left; own?: true }> {
  const base = await database(job.database, job.trace === true), apart = await database(job.own ?? { from: null, to: "" }, false);
  if (job.erase) {
    base.erase(job.erase);
    const left = base.leave();
    return { done: ERASED, ...(left ? { database: left } : {}) };
  }
  const rt = (await getQuickJS()).newRuntime();
  rt.setMemoryLimit(MEMORY);
  rt.setMaxStackSize(STACK);
  rt.setModuleLoader((name) => job.modules[name] ?? { error: new Error(`${name}: no such file in this action`) }, (from, name) => {
    if (!/^\.\/[\w.-]+$/.test(name)) return { error: new Error(`${from}: "${name}" cannot be imported; only a file beside it, as "./name.js"`) };
    return name.slice(2);
  });
  const vm = rt.newContext();
  const say = (h: QuickJSHandle): string => {
    const e = vm.dump(h);
    h.dispose();
    return e && typeof e === "object" && "message" in e ? `${e.name ?? "Error"}: ${e.message}${e.stack ? `\n${String(e.stack).trim()}` : ""}` : String(e);
  };
  vm.newString(JSON.stringify(job.context)).consume((h) => vm.setProp(vm.global, "__context", h));
  let n = 0, asked = 0;
  // Of the project, one at a time: the server answers its members between two
  // of them. Of what answers from elsewhere, a few are waited for together.
  type Asked = { call: number; name: string; args: string };
  const lane = (wide: number) => {
    const waiting: Asked[] = [];
    let out = 0;
    const next = () => { while (out < wide && waiting.length) { out++; send(waiting.shift()!); } };
    return { add: (m: Asked) => { waiting.push(m); next(); }, over: () => { out--; next(); } };
  };
  const near = lane(1), far = lane(AT_ONCE);
  vm.newFunction("__call", (name, args) => {
    if (n >= CALLS) return { error: vm.newError(`more than ${CALLS} calls in one run`) };
    const given = vm.getString(args);
    if ((asked += given.length) > ASKED) return { error: vm.newError("too much was asked in one run") };
    const id = ++n, p = vm.newPromise(), called = vm.getString(name).slice(0, 100), by = called.startsWith("project_") ? near : far;
    answers.set(id, (m) => {
      answers.delete(id);
      if (m.error !== undefined) vm.newError(m.error).consume((h) => p.reject(h));
      else vm.newString(m.value ?? "null").consume((h) => p.resolve(h));
      by.over();
      rt.executePendingJobs();
    });
    by.add({ call: id, name: called, args: given });
    return p.handle;
  }).consume((h) => vm.setProp(vm.global, "__call", h));
  vm.newFunction("__sql", (own, change, text, params) => {
    let r: unknown;
    try { r = { ok: (vm.dump(own) === true ? apart : base).ask(vm.dump(change) === true, vm.getString(text), JSON.parse(vm.getString(params))) }; }
    catch (e: any) { r = { error: String(e?.message ?? e) }; }
    return vm.newString(JSON.stringify(r));
  }).consume((h) => vm.setProp(vm.global, "__sql", h));
  const started = vm.evalCode(MAIN, "maurice.js", { type: "module" });
  if (started.error) throw new Error(say(started.error));
  started.value.dispose();
  // The module's own errors come with the first jobs.
  const jobs = rt.executePendingJobs();
  if (jobs.error) throw new Error(say(jobs.error));
  const result = vm.getProp(vm.global, "__result");
  if (vm.typeof(result) === "undefined") throw new Error("action.js could not be started");
  const settled = vm.resolvePromise(result);
  rt.executePendingJobs();
  const r = await settled;
  if (r.error) throw new Error(say(r.error));
  const done = vm.getString(r.value);
  if (done.length > RESULT) throw new Error(`its result is too large (${done.length} characters; ${RESULT} at most)`);
  // What it says went wrong is not kept, any more than what stopped it.
  const well = JSON.parse(done)?.isError !== true, left = well ? base.leave() : null, mine = well && job.own ? apart.leave() : null;
  return { done, ...(left ? { database: left } : {}), ...(mine ? { own: true as const } : {}) };
}

if (typeof process.send === "function") {
  const answers = new Map<number, (m: Extract<ToRunner, { answer: number }>) => void>();
  process.on("message", (m: ToRunner) => {
    if ("answer" in m) return answers.get(m.answer)?.(m);
    run(m.job, answers).then(send, (e) => send({ failed: String(e?.message ?? e).slice(0, 4_000) }));
  });
  // Bun, always, in Maurice; the workshop tries actions with Node, in a container with limits of its own.
  if (!process.versions.bun) { send({ ready: true }); } else {
  // Should memory still run out, this is what the system stops first.
  if (process.platform === "linux") try { writeFileSync("/proc/self/oom_score_adj", "1000"); } catch {}
  const guard = new Worker(new URL("./guard.ts", import.meta.url).href);
  guard.onmessage = () => send({ ready: true });
  guard.onerror = () => process.exit(1); // unwatched, it does not run
  // A little after the server's own limit, whose words are better.
  guard.postMessage({ memory: PROCESS, ms: (Number(process.argv[2]) || 30_000) + 2_000 });
  }
}
