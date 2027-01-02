/**
 * A tool server was added to a member's account: they are told, on their
 * devices at once and in their register (services/accountEvents.ts, which
 * says why both). By its name and its host: the rest of the address may hold
 * a key.
 */
import db from "../db";
import { recordAccountEvent } from "./accountEvents";
import { t, userLocale } from "./i18n";
import { pushToUser } from "./push";

/** What sends it; an object so a suite can listen. */
export const noticePush = { send: pushToUser as (userId: string, push: Parameters<typeof pushToUser>[1]) => Promise<unknown> };

/** `session`: the key of the session that added it, whose device is not told. */
export function toolServerAdded(memberId: string, server: { name: string; url: string }, session?: string | null): void {
  const subject = `${server.name.replace(/[\p{C}\p{Zl}\p{Zp}\s]+/gu, " ").trim()} (${new URL(server.url).host})`;
  recordAccountEvent(db, memberId, "tool_server_added", { subject });
  const lang = userLocale(memberId);
  void noticePush.send(memberId, {
    title: t(lang, "push.tool_server"), body: t(lang, "push.tool_server_body", subject),
    settings: "tools", app: "maurice", notSession: session,
  }).catch((e) => console.warn("[tools] the member could not be told of a new server:", e instanceof Error ? e.message : e));
}
