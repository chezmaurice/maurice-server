// The process an action's program runs in, one per call (index.ts starts it).
//
// The program is not run by Bun: it is interpreted by QuickJS, compiled to
// WebAssembly, which has no disk, no network, no process and no clock but the
// date. All it can reach is `callTool`, answered by the server over this
// process's channel. The process apart is for what an interpreter cannot
// promise — a program that never yields is killed with it.
import { getQuickJS, type QuickJSHandle } from "quickjs-emscripten";

export interface Job { modules: Record<string, string>; context: { today: string; locale: string } }
export type FromRunner = { ready: true } | { call: number; name: string; args: string } | { done: string } | { failed: string };
export type ToRunner = { job: Job } | { answer: number; value?: string; error?: string };

const MEMORY = 512 << 20, STACK = 1 << 20;
const send = (m: FromRunner) => process.send!(m);

const MAIN = `import action from "./action.js";
const { today, locale } = JSON.parse(__context);
const callTool = async (name, args = {}) => JSON.parse(await __call(String(name), JSON.stringify(args) ?? "{}"));
if (typeof action !== "function") throw new Error("action.js must export a function by default");
globalThis.__result = Promise.resolve(action({ callTool, today, locale })).then((r) => JSON.stringify(r) ?? "null");`;

async function run(job: Job, answers: Map<number, (m: Extract<ToRunner, { answer: number }>) => void>): Promise<string> {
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
  return vm.getString(r.value);
}

if (typeof process.send === "function") {
  const answers = new Map<number, (m: Extract<ToRunner, { answer: number }>) => void>();
  process.on("message", (m: ToRunner) => {
    if ("answer" in m) return answers.get(m.answer)?.(m);
    run(m.job, answers).then((done) => send({ done }), (e) => send({ failed: String(e?.message ?? e).slice(0, 4_000) }));
  });
  send({ ready: true });
}
