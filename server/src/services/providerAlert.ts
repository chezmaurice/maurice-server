/**
 * A provider refuses on billing grounds: the household's admins are told once,
 * by a notification, whoever met the refusal — a turn or work done aside, which
 * otherwise only stops. Not on a hosted household, whose account is not theirs.
 */
import db from "../db";
import { providerInfo } from "./aiConsent";
import { t, userLocale } from "./i18n";
import { pushToUser } from "./push";

const AGAIN_AFTER = 24 * 3600_000;
const told = new Map<string, number>();

export function tellAdmins(provider: string, push: typeof pushToUser = pushToUser): void {
  if (process.env.MAURICE_SPEND_CAP_USD || Date.now() - (told.get(provider) ?? -Infinity) < AGAIN_AFTER) return;
  told.set(provider, Date.now());
  const { name } = providerInfo(provider);
  for (const { id } of db.query(`SELECT id FROM users WHERE role = 'admin'`).all() as { id: string }[]) {
    const lang = userLocale(id);
    push(id, { title: t(lang, "alert.provider_refuses.title", name), body: t(lang, "alert.provider_refuses.body"), app: "maurice" }).catch(() => {});
  }
}
/** Tests start over. */
export const forgetTold = () => told.clear();
