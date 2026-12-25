/** What the Apple apps send when a document is attached to a conversation, asked of a whole server. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startHousehold, type Household } from "./_household";

let house: Household;
beforeAll(async () => { house = await startHousehold(); });
afterAll(() => house?.stop());

test("attached from the app: apart, then in the conversation's folder; filed in the library: where it was put", async () => {
  const ada = await house.join("ada");
  const send = async (name: string, named: boolean) => {
    const form = new FormData();
    form.set("file", new File(["contents"], name));
    if (named) form.set("name", name);
    const r = await fetch(`${house.base}/api/files/upload`, {
      method: "POST", body: form, headers: { Authorization: `Bearer ${ada.token}`, "User-Agent": "Maurice/83 CFNetwork/3860.300.31 Darwin/25.2.0" },
    });
    expect(r.status).toBe(200);
    return (await r.json()) as { id: string; folder_id: string | null };
  };
  const view = async () => (await (await house.call(ada.token, "GET", "/api/files")).json()) as any;
  expect((await view()).attachments).toBeNull();

  const filed = await send("lease.pdf", true), attached = await send("tickets.txt", false);
  expect(filed.folder_id).toBeNull();
  expect(attached.folder_id).toBe((await view()).attachments.folder_id);

  const convo = (await (await house.call(ada.token, "POST", "/api/conversations", { title: "Rome" })).json()) as any;
  const cid = convo.id ?? convo.conversation?.id;
  const put = await house.call(ada.token, "PUT", `/api/v1/composer/context/${cid}`, { items: [{ type: "file", id: filed.id }, { type: "file", id: attached.id }] });
  expect(put.status).toBe(200);

  const now = await view();
  const folder = now.folders.find((f: any) => f.id === now.files.find((f: any) => f.id === attached.id).folder_id);
  expect(folder.parent_id).toBe(now.attachments.folder_id);
  expect(now.attachments.folders).toEqual({ [folder.id]: cid });
  expect(now.attachments.files).toEqual({ [attached.id]: { conversation_id: cid } });
  expect(now.files.find((f: any) => f.id === filed.id).folder_id).toBeNull();
});
