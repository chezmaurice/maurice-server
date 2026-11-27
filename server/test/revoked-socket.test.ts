/**
 * INV-AUTH-06: a session that is over is refused at once on every route,
 * WebSocket included. A live socket is opened once and then only listens; it
 * is closed the moment the session it was opened with ends — signed out,
 * closed from another device, the member removed — and nobody else's is.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startHousehold, type Household, type Member } from "./_household";

let house: Household;
let ada: Member, ben: Member;
beforeAll(async () => {
  house = await startHousehold();
  ada = await house.join("ada");
  ben = await house.join("ben");
});
afterAll(async () => { await house?.stop(); });

type Listener = { closed: Promise<number>; ws: WebSocket; open: () => boolean };
function listen(token: string, path = "/api/me/ws"): Promise<Listener> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${house.base.replace("http", "ws")}${path}?token=${token}`);
    let done!: (code: number) => void;
    const closed = new Promise<number>((r) => { done = r; });
    ws.onclose = (e) => done(e.code);
    ws.onerror = () => reject(new Error("socket refused"));
    ws.onopen = () => resolve({ closed, ws, open: () => ws.readyState === WebSocket.OPEN });
  });
}
const within = <T>(p: Promise<T>, ms = 3000) => Promise.race([p, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), ms))]);
const soon = (ms = 200) => new Promise((r) => setTimeout(r, ms));

async function secondSession(): Promise<string> {
  const res = await house.call(null, "POST", "/api/auth/login", { username: "household-admin", password: "a password for a test household 1" });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

describe("INV-AUTH-06: a socket does not outlive its session", () => {
  test("signing out closes the sockets of that session, and nobody else's", async () => {
    const adas = await listen(ada.token);
    const room = await (await house.call(ada.token, "POST", "/api/conversations", {})).json() as { id: string };
    const adasRoom = await listen(ada.token, `/api/conversations/${room.id}/ws`);
    const bens = await listen(ben.token);

    expect((await house.call(ada.token, "POST", "/api/auth/logout")).status).toBe(200);
    expect(await within(adas.closed)).toBe(1008);
    expect(await within(adasRoom.closed)).toBe(1008);
    // The token no longer opens one either.
    await expect(listen(ada.token)).rejects.toThrow();
    await soon();
    expect(bens.open()).toBe(true);
    bens.ws.close();
  });

  test("closing the other devices closes their sockets and keeps one's own", async () => {
    const here = house.admin.token;
    const there = await secondSession();
    const mine = await listen(here);
    const theirs = await listen(there);

    expect((await house.call(here, "POST", "/api/me/sessions/close-others")).status).toBe(200);
    expect(await within(theirs.closed)).toBe(1008);
    await soon();
    expect(mine.open()).toBe(true);
    mine.ws.close();
  });

  test("a member who is removed stops hearing at once", async () => {
    const cleo = await house.join("cleo");
    const cleos = await listen(cleo.token);
    const bens = await listen(ben.token);

    expect((await house.call(house.admin.token, "DELETE", `/api/users/${cleo.id}`)).status).toBe(200);
    expect(await within(cleos.closed)).toBe(1008);
    await soon();
    expect(bens.open()).toBe(true);
    bens.ws.close();
  });
});
