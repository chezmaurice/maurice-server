/**
 * The whole server, as it is assembled in index.ts, answering a test
 * household (test/_household.ts) — every route it mounts (test/_routes.ts).
 *
 * INV-AUTH-01 — a request without credentials gets nothing: every mounted
 * route answers 401 or 403, except the ones written in PUBLIC below, each
 * with the reason it is open.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startHousehold, type Household } from "./_household";
import { mountedRoutes, type MountedRoute } from "./_routes";

let house: Household;
let routes: MountedRoute[] = [];

beforeAll(async () => {
  house = await startHousehold();
  const found = await mountedRoutes();
  expect(found.unresolved).toEqual([]);
  routes = found.routes;
}, 60_000);
afterAll(async () => { await house?.stop(); });

/** A route's path with something in each of its parameters. */
const concrete = (p: string) => p.replace(/:(\w+)(\{[^}]*\})?\??/g, "x").replace(/\*/g, "x");

// What answers without credentials, and why. Anything else that does is a
// failure of this suite, and so is a line here that no longer names a route.
const PUBLIC: Record<string, string> = {
  // Getting in: each takes a secret in its body and is braked (login-brake.test.ts).
  "POST /api/auth/login": "a PIN or a password is the credential",
  "POST /api/auth/enroll": "an invitation or device code is the credential",
  "POST /api/auth/review": "the review instance alone, behind its own address and word; 404 everywhere else",
  "POST /api/auth/nonce": "anyone about to present an attestation asks for one; rate limited",
  "POST /api/auth/attested": "the tower's signed attestation is the credential",
  "POST /api/auth/pair": "a pairing token is the credential",
  "POST /api/auth/terminal": "a terminal asks for the code a member then types in the app; rate limited, and worth nothing until they do",
  "POST /api/auth/terminal/token": "the secret the terminal was given is the credential",
  "POST /api/auth/setup": "answers only while no administrator exists, and then only from the machine (api-token-reach.test.ts)",
  "GET /login": "the web sign-in link: the token in it is the credential",
  "GET /export/:token": "a household export: the single-use token in the address is the credential",
  "POST /export/:token": "the same",
  "GET /api/tool-servers/oauth/callback": "where a service sends a member's browser back; the state it carries is checked",
  // Said to anyone, on purpose.
  "GET /api/health": "the household's name and colours, its identity key, whether it is set up: what an app shows before sign-in",
  "GET /healthz": "liveness; the detailed face needs the machine or a health token (health.test.ts)",
  "GET /join": "the invitation page: it holds nothing until a code is redeemed",
  "GET /join/maurice-tile.svg": "the mark shown on that page",
  "GET /api/web-themes": "the names of the themes shipped with the code",
  "GET /.well-known/apple-app-site-association": "what iOS reads to open links in the app",
  "GET /.well-known/assetlinks.json": "what Android reads to open links in the app",
  "GET /admin/brand/:file": "the provider logos the console shows, shipped with the code",
  "GET /admin/": "a redirect to /admin, which answers the machine only",
  // Pictures, by name: the apps load them without a header.
  "GET /api/images/:filename": "a generated picture, by its unguessable file name",
  "GET /api/avatars/:filename": "a member's avatar, by file name",
  "GET /api/link-images/:name": "a link card's cover, by its unguessable name (a salted hash)",
  "GET /api/garden-images/:member/*": "a picture of a garden entry, by its path",
};

describe("INV-AUTH-01: nothing without credentials", () => {
  test("every mounted route refuses an anonymous request, but for the written list", async () => {
    expect(routes.length).toBeGreaterThan(300);
    const open: string[] = [];
    for (const r of routes) {
      const method = r.method === "ALL" ? "GET" : r.method;
      const key = `${r.method} ${r.path}`;
      let status: number | string;
      try {
        // As it arrives by the household's public name: the tunnel's header is
        // what tells the server a request did not come from the machine itself.
        const res = await house.call(null, method, concrete(r.path), method === "GET" || method === "DELETE" ? undefined : {}, { "cf-ray": "test-CDG" });
        status = res.status;
        await res.arrayBuffer().catch(() => {});
      } catch (e: any) {
        status = `no answer (${e?.name ?? e})`;
      }
      if (status === 401 || status === 403) continue;
      if (key in PUBLIC) continue;
      open.push(`${key} → ${status}`);
    }
    expect(open).toEqual([]);
    const known = new Set(routes.map((r) => `${r.method} ${r.path}`));
    expect(Object.keys(PUBLIC).filter((k) => !known.has(k))).toEqual([]);
  }, 120_000);

  test("a credential that is not one is refused, not ignored", async () => {
    for (const token of ["nonsense", "maur_nonsense"]) {
      expect((await house.call(token, "GET", "/api/conversations")).status).toBe(401);
      expect((await house.call(token, "GET", "/api/users/me")).status).toBe(401);
    }
  });
});

// INV-ISO-01 — what one member holds, another member of the same household
// does not read, change or remove: every route that names a conversation is
// tried by someone who is not in it, and the conversation is found untouched.
describe("INV-ISO-01: a member's conversation is theirs", () => {
  test("no route that names a conversation opens it to another member, a guest or the administrator", async () => {
    const ada = await house.join("ada");
    const ben = await house.join("ben");
    const guest = await house.join("gus", "guest");

    const made = await house.call(ada.token, "POST", "/api/conversations", {});
    expect(made.status).toBeLessThan(300);
    const convo = (await made.json()) as { id: string };
    expect((await house.call(ada.token, "PATCH", `/api/conversations/${convo.id}`, { title: "Ada's own" })).status).toBeLessThan(300);
    const before = await (await house.call(ada.token, "GET", `/api/conversations/${convo.id}`)).json() as any;
    expect(before.title).toBe("Ada's own");

    const named = routes.filter((r) => r.path.startsWith("/api/conversations/:id"));
    expect(named.length).toBeGreaterThan(15);
    // Marking a conversation read touches the caller's own place in it: with
    // no place, nothing is written, and the answer says nothing about it.
    const INERT = new Set(["POST /api/conversations/:id/read"]);
    const let_in: string[] = [];
    for (const who of [ben, guest, house.admin]) {
      for (const r of named) {
        const url = r.path.replace(":id", convo.id).replace(":memberId", ada.id);
        const body = ["GET", "DELETE"].includes(r.method) ? undefined
          : { text: "hello", content: "hello", title: "taken", member_id: who.id, user_id: who.id, maurice_id: null, project_id: null, reason: "other", families: [] };
        const res = await house.call(who.token, r.method, url, body);
        await res.arrayBuffer().catch(() => {});
        if (res.status !== 403 && res.status !== 404 && !INERT.has(`${r.method} ${r.path}`)) let_in.push(`${who.username}: ${r.method} ${r.path} → ${res.status}`);
      }
      // Nor is it in their list or their search.
      const list = await (await house.call(who.token, "GET", "/api/conversations")).text();
      expect(list).not.toContain(convo.id);
      const search = await (await house.call(who.token, "GET", "/api/conversations/search?q=Ada")).text();
      expect(search).not.toContain(convo.id);
    }
    expect(let_in).toEqual([]);

    const after = await (await house.call(ada.token, "GET", `/api/conversations/${convo.id}`)).json() as any;
    expect(after.title).toBe("Ada's own");
    expect(after.messages).toEqual(before.messages);
    expect(after.participants.map((p: any) => p.id ?? p.user_id ?? p.member_id)).toEqual(before.participants.map((p: any) => p.id ?? p.user_id ?? p.member_id));
  }, 60_000);
});

// The same, for the other things a member makes that this household can hold
// without its tools: for each, someone else tries every route that names it.
// Two things are held: nothing of it comes back to them, and its owner finds
// it as it was. (A refusal is not required: a delete that finds nothing of
// the caller's to delete may say so or say nothing.)
describe("INV-ISO-01: what a member made is theirs", () => {
  type Made = { id: string; read: string };
  const MARK = "Ada-s-own-7c1f";
  const KINDS: Array<{ what: string; routes: string; make(ada: { token: string }): Promise<Made> }> = [
    {
      what: "a Maurice", routes: "/api/maurices/:",
      async make(ada) {
        const res = await house.call(ada.token, "POST", "/api/maurices", { name: MARK, prompt: `${MARK} prompt` });
        expect(res.status).toBe(201);
        const { id } = (await res.json()) as { id: string };
        return { id, read: `/api/maurices/${id}` };
      },
    },
    {
      what: "a project", routes: "/api/projects/:",
      async make(ada) {
        const res = await house.call(ada.token, "POST", "/api/projects", { name: MARK, goal: `${MARK} goal` });
        expect(res.status).toBe(201);
        const { id } = (await res.json()) as { id: string };
        return { id, read: `/api/projects/${id}` };
      },
    },
    {
      what: "a folder", routes: "/api/files/folder/:",
      async make(ada) {
        const res = await house.call(ada.token, "POST", "/api/files/folder", { name: MARK });
        expect(res.status).toBe(200);
        return { id: ((await res.json()) as { id: string }).id, read: "/api/files" };
      },
    },
    {
      what: "a file", routes: "/api/files/:",
      async make(ada) {
        const form = new FormData();
        form.set("file", new File([`${MARK} contents`], `${MARK}.txt`, { type: "text/plain" }));
        const res = await fetch(`${house.base}/api/files/upload`, { method: "POST", headers: { Authorization: `Bearer ${ada.token}` }, body: form });
        expect(res.status).toBe(200);
        return { id: ((await res.json()) as { id: string }).id, read: "/api/files" };
      },
    },
  ];

  test("nothing of it reaches another member, a guest or the administrator, and it stays as it was", async () => {
    const ada = await house.join("ada2");
    const others = [await house.join("ben2"), await house.join("gus2", "guest"), house.admin];
    const problems: string[] = [];
    for (const kind of KINDS) {
      const made = await kind.make(ada);
      const before = await (await house.call(ada.token, "GET", made.read)).text();
      expect(before).toContain(MARK);
      const named = routes.filter((r) => r.path.startsWith(kind.routes));
      expect(named.length).toBeGreaterThan(0);
      for (const who of others) {
        for (const r of named) {
          const url = r.path.replace(/:(\w+)/, made.id).replace(/:(\w+)/g, "x");
          const body = ["GET", "DELETE"].includes(r.method) ? undefined
            : { name: "taken", title: "taken", prompt: "taken", folder_id: null, parent_id: null, into: made.id, metrics: [{ name: "taken", target: 1 }] };
          const res = await house.call(who.token, r.method, url, body);
          const text = await res.text().catch(() => "");
          if (text.includes(MARK)) problems.push(`${kind.what} read by ${who.username}: ${r.method} ${r.path} → ${res.status}`);
        }
        // Nor in what they list for themselves.
        const listed = await (await house.call(who.token, "GET", made.read.replace(/\/[^/]+$/, (m) => (made.read === "/api/files" ? m : "")))).text();
        if (listed.includes(MARK)) problems.push(`${kind.what} listed for ${who.username}`);
      }
      const after = await (await house.call(ada.token, "GET", made.read)).text();
      if (after !== before) problems.push(`${kind.what} changed: ${after.slice(0, 200)}`);
    }
    expect(problems).toEqual([]);
  }, 60_000);
});

// INV-AUTH-08 — what is the administrator's is refused to everyone else, on
// every route that is theirs, and nobody makes themselves one.
describe("INV-AUTH-08: the administrator's routes are the administrator's", () => {
  // The routes that are the administrator's alone, by prefix or by name. A
  // route added under one of the prefixes is in the sweep without being listed.
  const ADMIN_PREFIXES = ["/api/admin/", "/api/reports", "/admin"];
  const ADMIN_ROUTES = new Set([
    "PATCH /api/users/household", "POST /api/users", "GET /api/users/invites", "POST /api/users/invites",
    "DELETE /api/users/invites/:code", "GET /api/users/:id/invite", "POST /api/users/:id/invite",
    "DELETE /api/users/:id/invite", "PATCH /api/users/:id", "DELETE /api/users/:id",
  ]);

  test("a member and a guest are refused on each of them, and nothing has changed afterwards", async () => {
    const mia = await house.join("mia");
    const guest = await house.join("gil", "guest");
    const theirs = routes.filter((r) => ADMIN_ROUTES.has(`${r.method} ${r.path}`) || ADMIN_PREFIXES.some((p) => r.path === p || r.path.startsWith(p)));
    expect(theirs.length).toBeGreaterThan(40);
    expect([...ADMIN_ROUTES].filter((k) => !routes.some((r) => `${r.method} ${r.path}` === k))).toEqual([]);

    const members = async () => JSON.stringify(((await (await house.call(house.admin.token, "GET", "/api/users")).json()) as any[]).map(({ last_active_at: _seen, ...rest }) => rest));
    const before = await members();
    const let_in: string[] = [];
    for (const who of [mia, guest]) {
      for (const r of theirs) {
        const method = r.method === "ALL" ? "GET" : r.method;
        // Aimed at the caller themself and at the administrator: the two accounts worth changing.
        for (const target of [who.id, house.admin.id]) {
          const url = r.path.replace(/:id\b/, target).replace(/:(\w+)(\{[^}]*\})?\??/g, "x").replace(/\*/g, "x");
          const body = ["GET", "DELETE"].includes(method) ? undefined
            : { role: "admin", is_child: false, may_publish: true, may_invite_guests: true, name: "taken", username: "taken", display_name: "taken", purpose: "member_request" };
          let status: number | string;
          try {
            const res = await house.call(who.token, method, url, body, { "cf-ray": "test-CDG" });
            status = res.status;
            await res.arrayBuffer().catch(() => {});
          } catch (e: any) { status = `no answer (${e?.name ?? e})`; }
          // Said to anyone, on purpose (see PUBLIC above): the logos the console shows, and a redirect to a page that answers the machine only.
          if (`${r.method} ${r.path}` in PUBLIC) continue;
          if (status !== 401 && status !== 403) let_in.push(`${who.username}: ${method} ${r.path} → ${status}`);
        }
      }
    }
    expect(let_in).toEqual([]);
    // Roles, flags, names and the list of members are as they were — all but
    // the time each caller was last seen, which their own requests moved.
    expect(await members()).toBe(before);
  }, 120_000);

  test("nobody makes themselves an administrator, or lifts a flag of their own", async () => {
    const mia = await house.join("mia2");
    const role = async () => {
      const all = (await (await house.call(house.admin.token, "GET", "/api/users")).json()) as any[];
      const me = all.find((u) => u.id === mia.id);
      return JSON.stringify({ role: me.role, is_child: me.is_child, may_publish: me.may_publish, may_invite_guests: me.may_invite_guests });
    };
    const before = await role();
    const wish = { role: "admin", is_child: false, may_publish: true, may_invite_guests: true, user_role: "admin", admin: true };
    for (const [method, url] of [["PATCH", "/api/users/me"], ["PATCH", "/api/users/me/preferences"], ["PATCH", `/api/users/${mia.id}`]] as const) {
      const res = await house.call(mia.token, method, url, wish, { "cf-ray": "test-CDG" });
      await res.arrayBuffer().catch(() => {});
    }
    expect(await role()).toBe(before);
    expect(JSON.parse(before).role).toBe("standard");
  }, 60_000);
});

// INV-AUTH-07 — what answers the machine only answers no request that came
// from elsewhere, whoever sends it: the console, the operator's routes, the
// local tools' endpoint, first-run setup. "From elsewhere" is tried the ways
// it happens: over the tunnel (the edge's headers), and by the household's
// public name. The administrator's own session does not open them.
describe("INV-AUTH-07: the machine's routes answer the machine", () => {
  const OPERATOR = /^\/api\/admin\/((mail|domains)(\/|$)|(conversations\/open|corpus\/reconcile|garden-export\/run)$)/;
  const machineOnly = (r: MountedRoute) =>
    r.path === "/admin" || (r.path.startsWith("/admin/") && !(`${r.method} ${r.path}` in PUBLIC))
    || OPERATOR.test(r.path) || r.path === "/api/ancillary" || r.path.startsWith("/api/ancillary/")
    || r.path.startsWith("/api/local/") || r.path === "/api/auth/setup";

  const arrivals: Array<[string, Record<string, string>]> = [
    ["over the tunnel", { "cf-ray": "test-CDG" }],
    ["over the tunnel, by another of its headers", { "cf-connecting-ip": "203.0.113.9" }],
    ["by the household's public name", { Host: "household.example" }],
    ["by the public name, claiming to be forwarded from the machine", { Host: "household.example", "X-Forwarded-For": "127.0.0.1", "X-Forwarded-Host": "localhost" }],
  ];

  test("each of them refuses a request from elsewhere, with the administrator's session or with none", async () => {
    const theirs = routes.filter(machineOnly);
    expect(theirs.length).toBeGreaterThan(30);
    expect(theirs.some((r) => r.path === "/api/ancillary")).toBe(true);
    expect(theirs.some((r) => OPERATOR.test(r.path))).toBe(true);
    const let_in: string[] = [];
    for (const [how, headers] of arrivals) {
      for (const token of [house.admin.token, null]) {
        for (const r of theirs) {
          const method = r.method === "ALL" ? "GET" : r.method;
          const url = concrete(r.path);
          let status: number | string;
          try {
            const res = await house.call(token, method, url, ["GET", "DELETE"].includes(method) ? undefined : {}, headers);
            status = res.status;
            await res.arrayBuffer().catch(() => {});
          } catch (e: any) { status = `no answer (${e?.name ?? e})`; }
          // First-run setup, once an administrator exists, says so to anyone: it has nothing left to give.
          if (r.path === "/api/auth/setup" && status === 409) continue;
          if (status !== 401 && status !== 403) let_in.push(`${how}, ${token ? "administrator" : "nobody"}: ${method} ${r.path} → ${status}`);
        }
      }
    }
    expect(let_in).toEqual([]);
  }, 180_000);

  test("the control: from the machine, the console and the local tools' endpoint do answer", async () => {
    // The same requests, as the machine sends them: not refused for where they come from.
    const consolePage = await house.call(null, "GET", "/admin");
    expect([200, 302]).toContain(consolePage.status);
    const tool = await house.call(null, "POST", "/api/ancillary", {});
    expect(tool.status).not.toBe(403);
    expect(tool.status).not.toBe(401);
    const operator = await house.call(house.admin.token, "POST", "/api/admin/corpus/reconcile", {});
    expect(operator.status).not.toBe(403);
  }, 60_000);
});
