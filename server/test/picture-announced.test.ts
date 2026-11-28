/**
 * A picture a turn has just made (services/images.ts, `announcePicture`): the
 * app is told of it before the message that names it is stored. For that
 * while its conversation's participants read it — and nobody else, and not
 * for long.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const db = (await import("../src/db")).default;
const { announcePicture, imagesDir, mayReadPicture } = await import("../src/services/images");
const { createConversation, addMessage, addParticipant } = await import("../src/services/conversations");

const [ANNA, BEN, CLEO] = ["pa-anna", "pa-ben", "pa-cleo"];
const NAME = "6d2f1b0a-7c3e-4f59-8a1b-2c3d4e5f6a7b.png";

beforeAll(() => {
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  for (const id of [ANNA, BEN, CLEO]) db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, id]);
  fs.writeFileSync(path.join(imagesDir, NAME), "png");
});
afterAll(() => fs.rmSync(path.join(imagesDir, NAME), { force: true }));

test("an announced picture is its conversation's until its message is stored, then by the message", () => {
  const convo = createConversation(ANNA).id;
  addParticipant(convo, BEN);
  // Made, named by no message yet, not announced: nobody's.
  for (const who of [ANNA, BEN, CLEO]) expect(mayReadPicture(NAME, who)).toBe(false);

  announcePicture(NAME, convo);
  expect(mayReadPicture(NAME, ANNA)).toBe(true);
  expect(mayReadPicture(NAME, BEN)).toBe(true);
  expect(mayReadPicture(NAME, CLEO)).toBe(false);
  expect(mayReadPicture(NAME, null)).toBe(false);

  // The announcement does not last: past its time, only a message names it.
  const real = Date.now;
  try {
    Date.now = () => real() + 11 * 60 * 1000;
    expect(mayReadPicture(NAME, ANNA)).toBe(false);
    addMessage(convo, "assistant", `![made](/api/images/${NAME})`);
    expect(mayReadPicture(NAME, ANNA)).toBe(true);
    expect(mayReadPicture(NAME, CLEO)).toBe(false);
  } finally {
    Date.now = real;
  }
});

test("a name that is not a picture of this server cannot be announced", () => {
  const convo = createConversation(ANNA).id;
  announcePicture("../maurice.db", convo);
  announcePicture("sub/dir.png", convo);
  expect(mayReadPicture("../maurice.db", ANNA)).toBe(false);
  expect(mayReadPicture("sub/dir.png", ANNA)).toBe(false);
});
