/**
 * INV-ISO-01 (ISO-15) — a picture sent in a conversation is its participants'.
 *
 * Two households (test/_household.ts): one that requires it
 * (MAURICE_CONVERSATION_PICTURES=members) and one as shipped while the apps
 * still load pictures without saying who they are. In each, a picture is
 * named in a message of a conversation Ada and Ben share; Cleo is a member of
 * the same household who is not in it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { startHousehold, type Household, type Member } from "./_household";

const PIXELS = "ZQPICTURE-bytes";
const NAME = "3f1c2a9e-5b7d-4c21-9a6e-0d4f8b7c6a51.jpg";
const ORPHAN = "9a8b7c6d-1e2f-4a3b-8c4d-5e6f7a8b9c0d.jpg";
const net = { "cf-ray": "test-CDG" };

type Scene = { house: Household; ada: Member; ben: Member; cleo: Member; convo: string };

async function scene(settings: Record<string, string>): Promise<Scene> {
  const house = await startHousehold(settings);
  const [ada, ben, cleo] = [await house.join("ada"), await house.join("ben"), await house.join("cleo")];
  const convo = ((await (await house.call(ada.token, "POST", "/api/conversations", {})).json()) as { id: string }).id;
  expect((await house.call(ada.token, "POST", `/api/conversations/${convo}/participants`, { member_id: ben.id })).status).toBe(201);
  const images = path.join(house.dir, "data", "images");
  fs.mkdirSync(images, { recursive: true });
  for (const name of [NAME, ORPHAN]) fs.writeFileSync(path.join(images, name), PIXELS);
  const db = new Database(path.join(house.dir, "data", "maurice.db"));
  db.run(`INSERT INTO messages (id, conversation_id, role, content, author_id) VALUES (?, ?, 'user', ?, ?)`,
    [crypto.randomUUID(), convo, `Regarde.\n\n![photo](/api/images/${NAME})`, ada.id]);
  db.close();
  return { house, ada, ben, cleo, convo };
}

const picture = (s: Scene, who: Member | null, name = NAME) => s.house.call(who?.token ?? null, "GET", `/api/images/${name}`, undefined, net);

describe("a household that requires it", () => {
  let s: Scene;
  beforeAll(async () => { s = await scene({ MAURICE_CONVERSATION_PICTURES: "members" }); }, 60_000);
  afterAll(async () => { await s?.house.stop(); });

  test("the participants read the picture; nobody else does, with or without a session", async () => {
    for (const who of [s.ada, s.ben]) {
      const res = await picture(s, who);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(PIXELS);
      expect(res.headers.get("cache-control")).toContain("private");
    }
    expect((await picture(s, null)).status).toBe(401);
    for (const who of [s.cleo, s.house.admin]) {
      const res = await picture(s, who);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain(PIXELS);
    }
    expect((await s.house.call("maur_nonsense", "GET", `/api/images/${NAME}`, undefined, net)).status).toBe(401);
  });

  test("a picture no message names is nobody's, and a name is not a pattern", async () => {
    for (const who of [s.ada, s.ben, s.cleo, s.house.admin]) expect((await picture(s, who, ORPHAN)).status).toBe(404);
    // `_` and `%` in a name are taken as written, not as "any character".
    expect((await picture(s, s.cleo, NAME.replace("3f1c", "____"))).status).toBe(404);
    expect((await picture(s, s.ada, "%25.jpg")).status).toBe(404);
  });

  test("someone who leaves the conversation no longer reads it", async () => {
    expect((await picture(s, s.ben)).status).toBe(200);
    const left = await s.house.call(s.ben.token, "DELETE", `/api/conversations/${s.convo}/participants/${s.ben.id}`, undefined, net);
    expect(left.status).toBeLessThan(300);
    expect((await picture(s, s.ben)).status).toBe(404);
    expect((await picture(s, s.ada)).status).toBe(200);
  });
});

describe("a household as shipped, while the apps say nothing of who they are", () => {
  let s: Scene;
  beforeAll(async () => { s = await scene({}); }, 60_000);
  afterAll(async () => { await s?.house.stop(); });

  test("a request that names nobody is served, as before", async () => {
    const res = await picture(s, null);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(PIXELS);
  });

  test("a request that says who is calling is already held to the rule", async () => {
    expect((await picture(s, s.ada)).status).toBe(200);
    expect((await picture(s, s.cleo)).status).toBe(404);
    expect((await picture(s, s.house.admin)).status).toBe(404);
  });
});
