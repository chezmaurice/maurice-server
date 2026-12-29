/**
 * Keeping the semantic index in step with what this server writes.
 *
 * The Python garden tool pushes each write to the corpus in-process. The Bun
 * server cannot: the corpus runs inside the MCP gateway, whose file watcher is
 * deliberately off (`corpus_server_context(watch=False)`). So an article fiche
 * written here — by the share sheet, the browser clipper, or the summariser —
 * would sit on disk indexed by nothing.
 *
 * It goes back out the way every other cross-process corpus call does: through
 * the gateway, scoped to the member, without the caller waiting. A few at a
 * time, and tried again when the gateway drops the call: forgetting a mailbox
 * pushes several hundred paths at once, and sent together most of them were
 * refused (29 December 2026). What still fails waits for the nightly pass,
 * which is not worth failing a save over.
 */

import fs from "node:fs";
import path from "node:path";
import { corpusCall } from "../../src/services/mcpClient";

/**
 * Which corpus source owns a path — the same rule as `_corpus_source_for` in
 * the garden MCP tool. Each source filters paths that are not its own, so a
 * wrong guess is indexed nowhere rather than indexed wrongly.
 */
export function corpusSourceFor(file: string): string {
  if (file.endsWith(".frag")) return "garden-fragments";
  if (path.basename(file, path.extname(file)).endsWith("-fiche")) return "garden-fiches";
  // <member>/notes/<locale>/<slug>.md — anything else at that depth is a
  // published card (a resource entry, a blog post, an essay, a page).
  if (path.basename(path.dirname(path.dirname(file))) === "notes") return "garden-notes";
  return "garden-cards";
}

/** Calls in flight at once, for the whole server. */
const AT_ONCE = 4;
/** Waits before the second and the third try. */
const RETRY_MS = [2_000, 10_000];

interface Push {
  memberId: string;
  file: string;
  deleted: boolean;
  tries: number;
}

type Call = (memberId: string, tool: string, args: any) => Promise<any>;
let call: Call = corpusCall;
let retryMs = RETRY_MS;
const waiting: Push[] = [];
let running = 0;

/** Tests only: another gateway, other waits; null puts the real ones back. */
export function setGardenIndexDeps(deps: { call: Call; retryMs?: number[] } | null): void {
  call = deps?.call ?? corpusCall;
  retryMs = deps?.retryMs ?? RETRY_MS;
}

function drain(): void {
  while (running < AT_ONCE && waiting.length) {
    const push = waiting.shift()!;
    running++;
    void send(push).finally(() => {
      running--;
      drain();
    });
  }
}

async function send(push: Push): Promise<void> {
  const { memberId, file, deleted } = push;
  // A file written again, or removed, since the first try had its own push:
  // this one would undo it.
  if (push.tries > 0 && fs.existsSync(file) === deleted) return;
  try {
    await call(memberId, "index_path", { source: corpusSourceFor(file), path: file, ...(deleted ? { deleted: true } : {}) });
  } catch (err) {
    const wait = retryMs[push.tries++];
    if (wait === undefined) {
      console.warn(`[corpus] ${deleted ? "unindex" : "index_path"}(${path.basename(file)}) failed: ${(err as Error)?.message || err}`);
      return;
    }
    const timer = setTimeout(() => {
      waiting.push(push);
      drain();
    }, wait);
    timer.unref?.();
  }
}

/** Index the markdown among these paths. Images and other files are skipped. */
export function indexGardenPaths(memberId: string, paths: string[]): void {
  for (const file of paths) {
    if (/\.(md|mdx|frag)$/.test(file)) waiting.push({ memberId, file, deleted: false, tries: 0 });
  }
  drain();
}

export function unindexGardenPath(memberId: string, file: string): void {
  waiting.push({ memberId, file, deleted: true, tries: 0 });
  drain();
}
