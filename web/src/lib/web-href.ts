/**
 * An address a page may turn into a link: `http` or `https`, nothing else.
 *
 * The `url` of an article, a podcast, a person or a fiche comes from what a
 * member saved, shared or was given — it is content, and a page that is read
 * by someone else must not make a `javascript:` or `data:` address of it
 * something to click. Anything else than a web address gives no link.
 */
export function webHref(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}
