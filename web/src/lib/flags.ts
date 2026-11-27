export type Flag = "public" | "encrypted" | "moc" | "translation" | "archived";

export function hasFlag(data: { flags?: string[] }, flag: Flag): boolean {
  return data.flags?.includes(flag) ?? false;
}

export const isPublic = (d: { flags?: string[] }) => hasFlag(d, "public");
export const isEncrypted = (d: { flags?: string[] }) => hasFlag(d, "encrypted");
export const isMoc = (d: { flags?: string[] }) => hasFlag(d, "moc");
export const isTranslation = (d: { flags?: string[] }) => hasFlag(d, "translation");
/**
 * Whether a page may be named — its title, description, picture, address — to
 * whoever is reading. The owner sees everything; a visitor is told of what was
 * published, and an encrypted note is published as a cipher only: nothing
 * around it says what it is about.
 */
export const isNamedTo = (d: { flags?: string[] }, owner: boolean) =>
  owner || (isPublic(d) && !isEncrypted(d));
export const isDraft = (d: { flags?: string[] }) => !hasFlag(d, "public");
