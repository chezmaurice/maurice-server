import { Hono } from "hono";
import { requireTerminal } from "../middleware/terminal";
import { endTerminal, memberOfTerminal } from "../services/terminals";
import { getUser, householdInfo } from "../services/users";
import workshopModel from "./workshopModel";

// What a terminal signed in from elsewhere reaches (docs/terminal.md), and all
// it reaches. Only a token of scope `projects` opens it, and that token opens
// nothing else.

const workshop = new Hono();
workshop.use("/*", requireTerminal);
workshop.route("/model", workshopModel);

/** This version has no projects to copy. */
workshop.get("/", (c) => c.json({ member: getUser(c.get("userId"))!.display_name, household: householdInfo().name, projects: [] }));

/** The terminal signs itself out. */
workshop.delete("/session", async (c) => {
  const who = (await memberOfTerminal((c.req.header("Authorization") ?? "").slice(7)))!;
  return c.json({ ok: endTerminal(who.member, who.id) });
});

export default workshop;
