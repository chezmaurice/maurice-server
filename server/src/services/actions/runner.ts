// The process an action's program runs in, one per call (index.ts starts it).
//
// The program is not run by Bun: it is interpreted by QuickJS, compiled to
// WebAssembly, which has no disk, no network, no process and no clock but the
// date. All it can reach is `callTool`, answered by the server over this
// process's channel, and `db`, the project's database (database.ts): SQLite in
// WebAssembly too, over a copy in memory. The process apart is for what an interpreter cannot
// promise — a program that never yields is killed with it.
import { readFileSync, writeFileSync } from "node:fs";
import { getQuickJS, type QuickJSHandle } from "quickjs-emscripten";
// @ts-ignore no types are published with it
import initSql from "sql.js";

export interface Job { modules: Record<string, string>; context: { today: string; locale: string; input: unknown }; database: { from: string | null; to: string } }
export type FromRunner = { ready: true } | { call: number; name: string; args: string } | { done: string; database?: { tables: boolean } } | { failed: string };
export type ToRunner = { job: Job } | { answer: number; value?: string; error?: string };

const MEMORY = 512 << 20, STACK = 1 << 20, DATABASE = 50 << 20, ROWS = 100_000;
const send = (m: FromRunner) => process.send!(m);

const MAIN = `import action from "./action.js";
const { today, locale, input } = JSON.parse(__context);
const callTool = async (name, args = {}) => JSON.parse(await __call(String(name), JSON.stringify(args) ?? "{}"));
const sql = (one, text, params = []) => { const r = JSON.parse(__sql(one, String(text), JSON.stringify(params) ?? "[]")); if (r.error) throw new Error("db: " + r.error); return r.ok; };
const db = { query: (text, params) => sql(false, text, params), run: (text, params) => sql(true, text, params) };
if (typeof action !== "function") throw new Error("action.js must export a function by default");
globalThis.__result = Promise.resolve(action({ input, db, callTool, today, locale })).then((r) => JSON.stringify(r) ?? "null");`;

/** The database, opened when it is first asked for. */
async function database(at: Job["database"]) {
  const SQL = await initSql(), was = at.from ? new Uint8Array(readFileSync(at.from)) : null;
  const schema = (d: any) => JSON.stringify(d.exec("SELECT type, name, sql FROM sqlite_master ORDER BY type, name"));
  let d: any = null, tables = "";
  const open = () => {
    if (d) return d;
    d = new SQL.Database(was ?? undefined);
    d.run(`PRAGMA foreign_keys = ON`);
    d.run(`PRAGMA max_page_count = ${DATABASE / 4096}`);
    tables = schema(d);
    return d;
  };
  return {
    ask(change: boolean, text: string, params: unknown): unknown {
      const base = open();
      if (params === null || typeof params !== "object") throw new Error("the parameters are a list, or an object of names");
      const flat = (v: unknown) => (typeof v === "boolean" ? Number(v) : v === undefined ? null : v);
      const given = Array.isArray(params) ? params.map(flat) : Object.fromEntries(Object.entries(params).map(([k, v]) => [/^[:@$]/.test(k) ? k : `:${k}`, flat(v)]));
      for (const v of Object.values(given)) if (v !== null && typeof v === "object") throw new Error("a value is a text, a number, true, false or null; JSON.stringify the rest");
      if (change && !Object.keys(given).length) base.exec(text);
      else if (change) base.run(text, given);
      else {
        const s = base.prepare(text), rows: unknown[] = [];
        try {
          s.bind(given);
          while (s.step()) { if (rows.push(s.getAsObject()) > ROWS) throw new Error(`more than ${ROWS} rows; ask for fewer`); }
        } finally { s.free(); }
        return rows;
      }
      return { changes: base.getRowsModified(), lastId: base.exec("SELECT last_insert_rowid()")[0].values[0][0] };
    },
    /** What it became, written out; null when nothing changed. */
    leave(): { tables: boolean } | null {
      if (!d) return null;
      const changed = schema(d) !== tables, now: Uint8Array = d.export();
      if (now.length > DATABASE) throw new Error(`the database is too large (${DATABASE >> 20} MB at most)`);
      if (was ? Buffer.compare(now, was) === 0 : !now.length || (!changed && now.length <= 4096)) return null;
      writeFileSync(at.to, now, { mode: 0o600 });
      return { tables: changed };
    },
  };
}

async function run(job: Job, answers: Map<number, (m: Extract<ToRunner, { answer: number }>) => void>): Promise<{ done: string; database?: { tables: boolean } }> {
  const base = await database(job.database);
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
  let n = 0;
  vm.newFunction("__call", (name, args) => {
    const id = ++n, p = vm.newPromise();
    answers.set(id, (m) => {
      answers.delete(id);
      if (m.error !== undefined) vm.newError(m.error).consume((h) => p.reject(h));
      else vm.newString(m.value ?? "null").consume((h) => p.resolve(h));
      rt.executePendingJobs();
    });
    send({ call: id, name: vm.getString(name), args: vm.getString(args) });
    return p.handle;
  }).consume((h) => vm.setProp(vm.global, "__call", h));
  vm.newFunction("__sql", (change, text, params) => {
    let r: unknown;
    try { r = { ok: base.ask(vm.dump(change) === true, vm.getString(text), JSON.parse(vm.getString(params))) }; }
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
  // What it says went wrong is not kept, any more than what stopped it.
  const left = JSON.parse(done)?.isError === true ? null : base.leave();
  return { done, ...(left ? { database: left } : {}) };
}

if (typeof process.send === "function") {
  const answers = new Map<number, (m: Extract<ToRunner, { answer: number }>) => void>();
  process.on("message", (m: ToRunner) => {
    if ("answer" in m) return answers.get(m.answer)?.(m);
    run(m.job, answers).then(send, (e) => send({ failed: String(e?.message ?? e).slice(0, 4_000) }));
  });
  send({ ready: true });
}
