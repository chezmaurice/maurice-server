/**
 * INV-ISO-15 — in a conversation of several, anyone leaves by themselves;
 * only whoever opened it (or an administrator of the household who is in it)
 * removes someone else.
 *
 * INV-ISO-10 — a member who left or was removed stops hearing the room at
 * once: the live socket they held on it is closed, and nothing said after
 * reaches them.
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

async function room(owner: Member, ...others: Member[]): Promise<string> {
  const made = await house.call(owner.token, "POST", "/api/conversations", {});
  const { id } = (await made.json()) as { id: string };
  for (const m of others) {
    expect((await house.call(owner.token, "POST", `/api/conversations/${id}/participants`, { member_id: m.id })).status).toBe(201);
  }
  return id;
}
const members = async (viewer: Member, id: string) =>
  ((await (await house.call(viewer.token, "GET", `/api/conversations/${id}/participants`)).json()) as { member_id: string }[]).map((p) => p.member_id).sort();

type Listener = { events: any[]; closed: Promise<number>; ws: WebSocket };
function listen(member: Member, id: string): Promise<Listener> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${house.base.replace("http", "ws")}/api/conversations/${id}/ws?token=${member.token}`);
    const events: any[] = [];
    let done!: (code: number) => void;
    const closed = new Promise<number>((r) => { done = r; });
    ws.onmessage = (e) => { try { const m = JSON.parse(String(e.data)); if (m.type !== "ping") events.push(m); } catch {} };
    ws.onclose = (e) => done(e.code);
    ws.onerror = () => reject(new Error("socket refused"));
    ws.onopen = () => resolve({ events, closed, ws });
  });
}
const soon = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const within = <T>(p: Promise<T>, ms = 3000) => Promise.race([p, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), ms))]);

describe("INV-ISO-15: who removes whom", () => {
  test("a participant does not remove another, and not whoever opened the room", async () => {
    const id = await room(ada, ben, cleo);
    for (const target of [ada, cleo]) {
      const res = await house.call(ben.token, "DELETE", `/api/conversations/${id}/participants/${target.id}`);
      expect(res.status).toBe(403);
      expect(((await res.json()) as any).code).toBe("not_owner");
    }
    expect(await members(ada, id)).toEqual([ada.id, ben.id, cleo.id].sort());
  });

  test("whoever opened the room removes someone; anyone leaves by themselves", async () => {
    const id = await room(ada, ben, cleo);
    expect((await house.call(ada.token, "DELETE", `/api/conversations/${id}/participants/${cleo.id}`)).status).toBe(200);
    expect((await house.call(ben.token, "DELETE", `/api/conversations/${id}/participants/${ben.id}`)).status).toBe(200);
    expect(await members(ada, id)).toEqual([ada.id]);
    // Out of the room, it is not there to act on any more.
    expect((await house.call(cleo.token, "DELETE", `/api/conversations/${id}/participants/${ada.id}`)).status).toBe(404);
  });

  test("an administrator of the household who is in the room removes someone", async () => {
    const id = await room(ada, ben, house.admin);
    expect((await house.call(house.admin.token, "DELETE", `/api/conversations/${id}/participants/${ben.id}`)).status).toBe(200);
    expect(await members(ada, id)).toEqual([ada.id, house.admin.id].sort());
    // One who is not in it does not reach it at all.
    const other = await room(ada, ben);
    expect((await house.call(house.admin.token, "DELETE", `/api/conversations/${other}/participants/${ben.id}`)).status).toBe(404);
  });
});

describe("INV-ISO-10: out of the room, out of earshot", () => {
  test("a removed member's socket is closed and hears nothing more", async () => {
    const id = await room(ada, ben, cleo);
    const bens = await listen(ben, id);
    const cleos = await listen(cleo, id);
    await soon();
    expect((await house.call(ada.token, "DELETE", `/api/conversations/${id}/participants/${ben.id}`)).status).toBe(200);
    expect(await within(bens.closed)).toBe(1008);
    const heardByBen = bens.events.length;

    // What happens next in the room reaches Cleo, not Ben.
    expect((await house.call(ada.token, "POST", `/api/conversations/${id}/participants`, { member_id: house.admin.id })).status).toBe(201);
    await soon();
    expect(cleos.events.some((e) => e.type === "participants" && e.participants.some((p: any) => p.member_id === house.admin.id))).toBe(true);
    expect(bens.events.length).toBe(heardByBen);
    // And Ben does not come back in.
    await expect(listen(ben, id)).rejects.toThrow();
    cleos.ws.close();
  });

  test("a member who leaves stops listening too, and the others do not", async () => {
    const id = await room(ada, ben);
    const bens = await listen(ben, id);
    const adas = await listen(ada, id);
    await soon();
    expect((await house.call(ben.token, "POST", `/api/conversations/${id}/leave`)).status).toBe(200);
    expect(await within(bens.closed)).toBe(1008);
    await soon();
    expect(adas.ws.readyState).toBe(WebSocket.OPEN);
    adas.ws.close();
  });
});

describe("INV-PARTAGE-04: out of the room, out of reach", () => {
  // Every route on one conversation, as whoever just left it or was taken out of it.
  // Not listed: POST …/read, which only stamps the caller's own participant row
  // (nothing, once they are out) and answers ok either way: it opens nothing.
  const reach = (m: Member, id: string) => [
    house.call(m.token, "GET", `/api/conversations/${id}`),
    house.call(m.token, "GET", `/api/conversations/${id}/export`),
    house.call(m.token, "GET", `/api/conversations/${id}/participants`),
    house.call(m.token, "GET", `/api/conversations/${id}/tool-families`),
    house.call(m.token, "GET", `/api/conversations/${id}/turn`),
    house.call(m.token, "POST", `/api/conversations/${id}/messages`, { content: "ZQAFTER" }),
    house.call(m.token, "POST", `/api/conversations/${id}/participants`, { member_id: m.id }),
    house.call(m.token, "PATCH", `/api/conversations/${id}`, { title: "ZQAFTER" }),
    house.call(m.token, "PATCH", `/api/conversations/${id}/maurice`, { enabled: true }),
    house.call(m.token, "POST", `/api/conversations/${id}/turn/stop`, {}),
    house.call(m.token, "DELETE", `/api/conversations/${id}`),
  ];

  test("a member taken out of a room, and one who left it, reach none of its routes; those who stay still do", async () => {
    const id = await room(ada, ben, cleo);
    expect((await house.call(cleo.token, "GET", `/api/conversations/${id}`)).status).toBe(200);
    expect((await house.call(ada.token, "DELETE", `/api/conversations/${id}/participants/${cleo.id}`)).status).toBe(200);
    expect((await house.call(ben.token, "POST", `/api/conversations/${id}/leave`, {})).status).toBe(200);
    for (const gone of [cleo, ben]) {
      const statuses = (await Promise.all(reach(gone, id))).map((r, i) => [i, r.status]);
      expect([gone.id, statuses.filter(([, s]) => s < 400)]).toEqual([gone.id, []]);
    }
    expect((await house.call(ada.token, "GET", `/api/conversations/${id}`)).status).toBe(200);
    expect(await members(ada, id)).toEqual([ada.id]);
    const list = (await (await house.call(cleo.token, "GET", "/api/conversations")).json()) as any;
    expect(JSON.stringify(list)).not.toContain(id);
  });
});
