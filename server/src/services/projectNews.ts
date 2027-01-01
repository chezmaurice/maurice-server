/** What the people in a project are told of it on their devices. */
import { memberLocale } from "./domainBriefs";
import { t } from "./i18n";
import { peopleOf } from "./projectMembers";
import { pushToUser } from "./push";

/** The people in it, that a version waits for them. Answers the names of those
 *  a device of whom took the notice. */
export async function tellVersion(p: { id: string; name: string; owner: { name: string } }): Promise<string[]> {
  const told = await Promise.all(peopleOf(p.id).filter((x) => x.state === "in").map(async (x) =>
    (await pushToUser(x.id, { title: p.name, body: t(memberLocale(x.id).slice(0, 2), "push.project_version", p.owner.name), app: "maurice" })) ? x.name : null));
  return told.filter((n) => n !== null);
}
