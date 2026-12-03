// /git/<member>.git — a member's garden as a git address (17 October 2026),
// for `git clone`, Obsidian Git and Working Copy; pushes since 3 December 2026.
//
// HTTP Basic: any username, a `maur_…` token as the password — a `git` token
// (minted by GET /api/me/git, opens this and nothing else) or a `full` one.
// The token's member must be the garden's: a member clones their own garden
// and no one else's, whatever is shared with them on the web — and pushes to
// their own alone, one push at a time per garden. What a push may bring is
// decided by services/gitPreReceive.ts; what follows it, by gardenPush.ts.
// services/gitHttp.ts runs git's own http-backend behind this.

import { Hono } from "hono";
import { join } from "node:path";
import { validateGitToken } from "../middleware/auth";
import { exportGardenNow } from "../services/gardenExport";
import { afterGardenPush, headOf } from "../services/gardenPush";
import { ensureGardenRepo, isGardenDir, serveGitHttp, text } from "../services/gitHttp";
import { gardensRoot } from "../services/gardensRoot";
import { getUser } from "../services/users";

const BUSY =
  "Another push to these notes is under way: try again in a moment.\n" +
  "Un autre envoi vers ces notes est en cours : réessayez dans un instant.";

/** Gardens a push is being received into. */
const pushing = new Set<string>();

const git = new Hono();

/** The member a request's Basic credentials belong to, or null. */
async function basicMember(header: string | undefined): Promise<string | null> {
  if (!header?.startsWith("Basic ")) return null;
  let decoded: string;
  try { decoded = atob(header.slice(6).trim()); } catch { return null; }
  const password = decoded.slice(decoded.indexOf(":") + 1);
  return validateGitToken(password);
}

git.all("/*", async (c) => {
  const m = c.req.path.match(/^\/git\/([A-Za-z0-9][A-Za-z0-9._-]*)\.git(\/.*)?$/);
  if (!m) return text(404, "Not a notes address.");
  const [, member, sub = "/"] = m;
  const service = c.req.query("service");

  const advert = c.req.method === "GET" && sub === "/info/refs" &&
    (service === "git-upload-pack" || service === "git-receive-pack");
  const fetch = c.req.method === "POST" && sub === "/git-upload-pack";
  const push = c.req.method === "POST" && sub === "/git-receive-pack";
  if (!advert && !fetch && !push) return text(404, "Only git's smart HTTP protocol is served here.");
  const mode = push || service === "git-receive-pack" ? "push" : "fetch";

  const userId = await basicMember(c.req.header("Authorization"));
  if (!userId) {
    return text(401, "A Maurice git token is the password (Settings → My data).", {
      "WWW-Authenticate": 'Basic realm="Maurice", charset="UTF-8"',
    });
  }
  const user = getUser(userId);
  if (!user || user.username !== member) return text(403, "These notes are not yours.");

  const root = join(gardensRoot(), member);
  if (!isGardenDir(root)) return text(404, "You have no notes on this household.");
  const repo = await ensureGardenRepo(root);
  if (!repo.ok) {
    console.error(`[git] ${member}: ${repo.reason}`);
    return text(409, `These notes cannot be served: ${repo.reason}.`);
  }
  if (repo.created) {
    // The night's export skips a garden that is not a repository; this one has
    // just become one, so it gets its export now, before this first clone is
    // served. A failed export does not hold the clone back.
    console.log(`[git] ${member}: garden put under version control`);
    await exportGardenNow(userId).catch((e) => console.error(`[garden-export] ${member}: ${(e as Error).message}`));
  }

  if (!push) return serveGitHttp(c.req.raw, root, sub, member, { mode });

  if (pushing.has(root)) return text(409, BUSY);
  pushing.add(root);
  const before = headOf(root);
  let released = false;
  const release = () => { if (!released) { released = true; pushing.delete(root); } };
  try {
    return await serveGitHttp(c.req.raw, root, sub, member, {
      mode,
      onExit: () => {
        release();
        afterGardenPush(userId, member, root, before);
      },
    });
  } catch (e) {
    release();
    throw e;
  }
});

export default git;
