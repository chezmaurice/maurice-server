/**
 * A member's list of conversations follows from one device to another: what
 * they start, rename or delete on one reaches the others they have open, as
 * `conversations_changed` on their own socket (GET /api/me/ws). A room's
 * rename, its deletion and a removal reach the participants concerned, and
 * nobody else.
 *
 * Against the whole server (test/_household.ts), with real sockets.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startHousehold, type Household, type Member } from "./_household";

let house: Household;
let ada: Member, ben: Member, cleo: Member;

beforeAll(async () => {
  house = await startHousehold();
  ada = await house.join("ada");
  ben = await house.join("ben");
  cleo = await house.join("cleo");
}, 60_000);
afterAll(async () => { await house?.stop(); });

type Change = { type: string; conversationId: string; change: string };
type Device = { changes: Change[]; ws: WebSocket };
/** Another device of this member, open: its socket on the member's own channel. */
function device(member: Member): Promise<Device> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${house.base.replace("http", "ws")}/api/me/ws?token=${member.token}`);
    const changes: Change[] = [];
    ws.onmessage = (e) => { try { const m = JSON.parse(String(e.data)); if (m.type === "conversations_changed") changes.push(m); } catch {} };
    ws.onerror = () => reject(new Error("socket refused"));
    ws.onopen = () => resolve({ changes, ws });
  });
}
const soon = (ms = 200) => new Promise((r) => setTimeout(r, ms));
const start = async (m: Member) =>
  ((await (await house.call(m.token, "POST", "/api/conversations", {})).json()) as { id: string }).id;
const of = (d: Device, id: string) => d.changes.filter((c) => c.conversationId === id).map((c) => c.change);

describe("a member's own conversations", () => {
  test("started, named by its first message, renamed, deleted: each reaches their other device, and only theirs", async () => {
    const [mine, theirs] = [await device(ada), await device(ben)];
    try {
      const id = await start(ada);
      await soon();
      expect(of(mine, id)).toEqual(["created"]);

      // The first message gives it its title; the second changes nothing in the list.
      for (const content of ["Where do swifts sleep?", "And in winter?"]) {
        expect((await house.call(ada.token, "POST", `/api/conversations/${id}/messages`, { content, summon: false })).status).toBe(200);
      }
      await soon();
      expect(of(mine, id)).toEqual(["created", "renamed"]);

      expect((await house.call(ada.token, "PATCH", `/api/conversations/${id}`, { title: "Swifts" })).status).toBe(200);
      expect((await house.call(ada.token, "DELETE", `/api/conversations/${id}`)).status).toBe(200);
      await soon();
      expect(of(mine, id)).toEqual(["created", "renamed", "renamed", "deleted"]);
      expect(mine.changes.every((c) => Object.keys(c).sort().join() === "change,conversationId,type")).toBe(true);
      expect(theirs.changes).toEqual([]);
    } finally { mine.ws.close(); theirs.ws.close(); }
  });

  test("what the member may not do tells nobody", async () => {
    const id = await start(ada);
    const [mine, theirs] = [await device(ada), await device(ben)];
    try {
      expect((await house.call(ben.token, "PATCH", `/api/conversations/${id}`, { title: "Mine now" })).status).toBe(404);
      expect((await house.call(ben.token, "DELETE", `/api/conversations/${id}`)).status).toBe(404);
      await soon();
      expect(mine.changes).toEqual([]);
      expect(theirs.changes).toEqual([]);
    } finally { mine.ws.close(); theirs.ws.close(); }
  });
});

describe("a room", () => {
  test("its rename and its deletion reach everyone in it; a removal or a leaving, the one who went", async () => {
    const id = await start(ada);
    for (const m of [ben, cleo]) {
      expect((await house.call(ada.token, "POST", `/api/conversations/${id}/participants`, { member_id: m.id })).status).toBe(201);
    }
    const [a, b, c] = [await device(ada), await device(ben), await device(cleo)];
    try {
      expect((await house.call(ada.token, "PATCH", `/api/conversations/${id}`, { title: "The three of us" })).status).toBe(200);
      await soon();
      expect([of(a, id), of(b, id), of(c, id)]).toEqual([["renamed"], ["renamed"], ["renamed"]]);

      expect((await house.call(ada.token, "DELETE", `/api/conversations/${id}/participants/${cleo.id}`)).status).toBe(200);
      expect((await house.call(ben.token, "POST", `/api/conversations/${id}/leave`)).status).toBe(200);
      await soon();
      expect([of(a, id), of(b, id), of(c, id)]).toEqual([["renamed"], ["renamed", "left"], ["renamed", "left"]]);

      // Gone from the room, they are not told what becomes of it.
      expect((await house.call(ada.token, "DELETE", `/api/conversations/${id}`)).status).toBe(200);
      await soon();
      expect([of(a, id), of(b, id), of(c, id)]).toEqual([["renamed", "deleted"], ["renamed", "left"], ["renamed", "left"]]);
    } finally { for (const d of [a, b, c]) d.ws.close(); }
  });

  test("deleted by whoever opened it, it leaves the lists of those still in it", async () => {
    const id = await start(ada);
    expect((await house.call(ada.token, "POST", `/api/conversations/${id}/participants`, { member_id: ben.id })).status).toBe(201);
    const [b, c] = [await device(ben), await device(cleo)];
    try {
      expect((await house.call(ada.token, "DELETE", `/api/conversations/${id}`)).status).toBe(200);
      await soon();
      expect(of(b, id)).toEqual(["deleted"]);
      expect(c.changes).toEqual([]);
    } finally { b.ws.close(); c.ws.close(); }
  });
});
