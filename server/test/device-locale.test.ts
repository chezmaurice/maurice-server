// The device's language, as the app reports it, kept beside the member's own
// choice: what the interface speaks while `locale` is null.
import { afterAll, describe, expect, test } from "bun:test";

const { getUserPreferences, updateUserPreferences } = await import("../src/services/users");
const { userLocale } = await import("../src/services/i18n");
const { default: db } = await import("../src/db");
const { MEMBER } = await import("./_member");

describe("device locale", () => {
  // Left as it was found: the device's language now decides what the server
  // writes for this member, and other suites expect English.
  afterAll(() => db.run(`UPDATE user_preferences SET locale = NULL, device_locale = NULL WHERE user_id = ?`, [MEMBER.id]));

  test("is kept as its base language, beside a null choice", () => {
    updateUserPreferences(MEMBER.id, { locale: null, device_locale: "fr-BE" });
    expect(getUserPreferences(MEMBER.id)).toMatchObject({ locale: null, device_locale: "fr" });
  });

  test("a value that is not a language leaves the last one", () => {
    updateUserPreferences(MEMBER.id, { device_locale: "<script>" as any });
    expect(getUserPreferences(MEMBER.id).device_locale).toBe("fr");
  });

  test("choosing a language and going back to the device's clears the choice", () => {
    updateUserPreferences(MEMBER.id, { locale: "en" });
    expect(getUserPreferences(MEMBER.id).locale).toBe("en");
    updateUserPreferences(MEMBER.id, { locale: null });
    expect(getUserPreferences(MEMBER.id)).toMatchObject({ locale: null, device_locale: "fr" });
  });

  test("the server writes in the device's language for a member who chose none", () => {
    updateUserPreferences(MEMBER.id, { locale: null, device_locale: "fr-FR" });
    expect(userLocale(MEMBER.id)).toBe("fr");
    // Their own choice wins over the device.
    updateUserPreferences(MEMBER.id, { locale: "it" });
    expect(userLocale(MEMBER.id)).toBe("it");
    // Nothing known at all: English.
    db.run(`UPDATE user_preferences SET locale = NULL, device_locale = NULL WHERE user_id = ?`, [MEMBER.id]);
    expect(userLocale(MEMBER.id)).toBe("en");
  });
});
