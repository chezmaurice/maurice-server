// The person beside a corpus hit (lot 5 of specs/contacts.md;
// services/personContext.ts). What is held down: a hit that mentions someone
// with a relation — by a link to their fiche, or by a full name in either
// order, accents and case aside — carries one line saying who they are to
// the member now, dated and marked confirmed or not; a first name alone
// matches nothing; the person's own fiche or fragment gets nothing; a fiche
// without a relation, or with a rejected one, says nothing; a pending
// relation attached this way enters the "À vérifier" footer.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";

const GARDENS = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "maurice-person-ctx-"));
process.env.MAURICE_GARDENS_DIR = GARDENS;

const db = (await import("../src/db")).default;
const ctx = await import("../src/services/personContext");
const footer = await import("../src/services/reviewFooter");
const { fragmentHash } = await import("../src/services/mailPeople");

const ANNA = "pc-anna";
const dir = path.join(GARDENS, ANNA, "people", "fr");

function fiche(basename: string, fm: string, body: string) {
  fs.writeFileSync(path.join(dir, `${basename}.md`), `---\n${fm}\n---\n\n${body}`);
}

beforeAll(() => {
  db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [ANNA, ANNA, "Anna"]);
});

beforeEach(() => {
  fs.rmSync(path.join(GARDENS, ANNA), { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  ctx._clearPeopleIndex();
  ctx._clearFichesByAddress();
  const jean = "Ton collègue chez Acme, parti en mars 2026. — [3 mars 2026, Jean, « Dernier jour » · Gmail](maurice-mail:m1)";
  fiche("jean-dupont-fiche", `title: Jean Dupont\nresource_collection: people\nstatus: confirmed\nrelation:\n  status: confirmed\n  since: "2021"\n  until: "2026-03"\n  written_hash: ${fragmentHash(jean)}`, `## La relation\n\n${jean}\n`);
  const livia = "La mère de tes enfants.";
  fiche("conti-livia-fiche", `title: Conti Livia\nresource_collection: people\nrelation:\n  status: pending\n  written_hash: ${fragmentHash(livia)}\nmeta:\n  author: maurice`, `## La relation\n\n${livia}\n`);
  fiche("marc-fiche", `title: Marc\nrelation:\n  status: pending\n  written_hash: x`, `## La relation\n\nUn voisin.\n`);
  fiche("francisco-varela-fiche", `title: Francisco Varela\nresource_collection: people`, `## Journal\n\n- Lu en 2024.\n`);
  const eve = "Une ancienne cliente.";
  fiche("eve-martin-fiche", `title: Eve Martin\nrelation:\n  status: rejected\n  written_hash: ${fragmentHash(eve)}`, `## La relation\n\n${eve}\n`);
});

afterAll(() => fs.rmSync(GARDENS, { recursive: true, force: true }));

test("who has a relation to say, and by which names", () => {
  const idx = ctx.peopleIndex(ANNA);
  expect(idx.map((e) => e.basename).sort()).toEqual(["conti-livia-fiche", "jean-dupont-fiche", "marc-fiche"]);
  const jean = idx.find((e) => e.basename === "jean-dupont-fiche")!;
  expect(jean).toMatchObject({ relation: "Ton collègue chez Acme, parti en mars 2026.", status: "confirmed", since: "2021", until: "2026-03" });
  expect(idx.find((e) => e.basename === "marc-fiche")!.names).toEqual([]); // a first name alone is no name to match
  expect(ctx.personLine(jean)).toBe("Jean Dupont — Ton collègue chez Acme, parti en mars 2026. (2021 → 2026-03) [confirmed by the member]");
});

test("a full name in either order, accents and case aside, or a link; never a first name alone", () => {
  const idx = ctx.peopleIndex(ANNA);
  const who = (t: string) => ctx.mentionsIn(t, idx).map((e) => e.basename);
  expect(who("Réunion avec JEAN DUPONT sur la feature du client.")).toEqual(["jean-dupont-fiche"]);
  expect(who("Livia Conti a appelé l'école.")).toEqual(["conti-livia-fiche"]);
  expect(who("Voir [[jean-dupont-fiche|Jean]] pour le contexte.")).toEqual(["jean-dupont-fiche"]);
  expect(who("Marc est passé, Jean aussi, et Livia.")).toEqual([]);
  expect(who("Jean-Dupontesque n'est pas un nom.")).toEqual([]);
});

test("each hit carries the people it mentions; the person's own fiche does not; a pending relation enters the footer", () => {
  const CONVO = "pc-convo";
  footer.startReview(CONVO);
  const rows = [
    { file_path: `${GARDENS}/${ANNA}/notes/fr/feature-x.md`, title: "Feature X", text: "Jean Dupont nous a expliqué la feature pour le client. Livia Conti était là." },
    { file_path: `${dir}/conti-livia-fiche/_fragments/001.frag`, title: "Courrier", text: "Conti Livia t'envoie les bordereaux." },
    { file_path: `${GARDENS}/${ANNA}/notes/fr/rien.md`, title: "Rien", text: "Personne ici." },
  ];
  const narrowed = JSON.stringify({ results: rows.map((r) => ({ source: r.title, kind: "note", passage: r.text })) });
  const out = JSON.parse(ctx.attachPeople(CONVO, ANNA, narrowed, rows));
  expect(out.results[0].people).toEqual([
    "Jean Dupont — Ton collègue chez Acme, parti en mars 2026. (2021 → 2026-03) [confirmed by the member]",
    "Conti Livia — La mère de tes enfants. [not confirmed yet]",
  ]);
  expect(out.results[1].people).toBeUndefined();
  // The person's own fragment carries their fiche's summary instead.
  expect(out.results[1].person).toBe("Conti Livia — La mère de tes enfants. [not confirmed yet]");
  expect(out.results[2].people).toBeUndefined();
  const f = footer.takeFooter(CONVO, ANNA, "https://home.example", "fr")!;
  expect(f).toContain("[Conti Livia](https://home.example/g/pc-anna/fr/fiches/people/conti-livia-fiche#relation) · la relation : « La mère de tes enfants. »");
  expect(f).not.toContain("Jean Dupont"); // confirmed: nothing to check
  // Nothing to attach, or a shape it does not know: the text as it was.
  const others = rows.filter((r) => !r.file_path.includes("-fiche"));
  const plain = JSON.stringify({ results: others.map((r) => ({ source: r.title, kind: "note", passage: r.text.replace("Jean Dupont", "Jean").replace("Livia Conti", "Livia") })) });
  expect(ctx.attachPeople(CONVO, ANNA, plain, others.map((r) => ({ ...r, text: "" })))).toBe(plain);
  expect(ctx.attachPeople(CONVO, ANNA, "not json", rows)).toBe("not json");
});

test("an exchanges result carries the fiche its addresses belong to — relation and fragments, not the exchanges again — and its pending marks; a rejected address, or none, brings nothing", () => {
  fiche("celine-fiche", `title: Céline\nresource_collection: people\nstatus: pending\nidentities:\n  - address: line@fidulex.example\n    status: pending\n  - address: old@fidulex.example\n    status: rejected`,
    `## La relation\n\nTon experte-comptable.\n\n## Les échanges\n\n3 message(s).\n\n## D'où ça vient\n\nUne machine.\n`);
  fs.mkdirSync(path.join(dir, "celine-fiche", "_fragments"), { recursive: true });
  fs.writeFileSync(path.join(dir, "celine-fiche", "_fragments", "001.frag"), `---\nsummary: Courrier · Proton\norigin: mail\nstatus: pending\n---\n## Resté ouvert\n\n- La question des frais, sans réponse.\n`);
  footer.startReview("c-ex");
  const hint = ctx.fichesForExchanges("c-ex", ANNA, { addresses: ["LINE@fidulex.example"], total: 3, messages: [] });
  expect(hint).toContain(`### Céline — people/fr/celine-fiche (garden__get_fiche resource_id "celine", locale "fr")`);
  expect(hint).toContain("Ton experte-comptable.");
  expect(hint).toContain("(Courrier · Proton, not confirmed yet)\n## Resté ouvert\n\n- La question des frais, sans réponse.");
  expect(hint).not.toContain("3 message(s)");
  expect(hint).not.toContain("Une machine");
  expect(hint).toContain("say it is unconfirmed");
  expect(footer.takeFooter("c-ex", ANNA, "https://x.example", "fr")).toContain("Céline");
  expect(ctx.fichesForExchanges("c-ex", ANNA, { addresses: ["old@fidulex.example"] })).toBe("");
  expect(ctx.fichesForExchanges("c-ex", ANNA, { addresses: ["nobody@x.example"] })).toBe("");
  expect(ctx.fichesForExchanges("c-ex", null, { addresses: ["line@fidulex.example"] })).toBe("");
  expect(ctx.fichesForExchanges("c-ex", ANNA, null)).toBe("");
});

test("a hit in a person's own fiche carries its summary — who, the addresses, the last exchange — once per fiche", () => {
  fiche("thomas-fiche", `title: Thomas de Villers\nresource_collection: people\nidentities:\n  - address: thomas@studio.example\n    status: confirmed\n  - address: old@x.example\n    status: rejected\nrelation:\n  status: pending\n  since: "2024-02"\n  written_hash: ${fragmentHash("Un ami, des infos tech. — [19 févr. 2024, Thomas, « Les news » · Proton](maurice-mail:m1)")}`,
    `## La relation\n\nUn ami, des infos tech. — [19 févr. 2024, Thomas, « Les news » · Proton](maurice-mail:m1)\n\n## Les échanges\n\n214 message(s) échangé(s) depuis le 3 mars 2011 ; le dernier le 22 juil. 2026.\n\n- [22 juil. 2026, Anna Morel, « Retour \\[de\\] voyage » · Proton](maurice-mail:m9)\n- [19 juin 2026, Thomas, « Invitation » · Gmail](maurice-mail:m8)\n`);
  const rows = [
    { title: "Thomas de Villers", text: "## La relation", file_path: `${dir}/thomas-fiche.md` },
    { title: "", text: "Courrier", file_path: `${dir}/thomas-fiche/_fragments/002.frag` },
  ];
  const out = JSON.parse(ctx.attachPeople("c-sum", ANNA, JSON.stringify({ results: rows.map((r) => ({ title: r.title, text: r.text })) }), rows));
  const p = out.results[0].person as string;
  expect(p).toStartWith("Thomas de Villers — Un ami, des infos tech. (2024-02 → …) [not confirmed yet]");
  expect(p).toContain("Addresses: thomas@studio.example.");
  expect(p).not.toContain("old@x.example");
  expect(p).toContain("Their mail: 214 message(s) échangé(s) depuis le 3 mars 2011 ; le dernier le 22 juil. 2026. Last message: 22 juil. 2026, Anna Morel, « Retour [de] voyage » · Proton.");
  expect(out.results[1].person).toBeUndefined(); // once per fiche
});

test("a link's label: escapes kept apart, and a run of backslashes read in a straight line", () => {
  expect(ctx.unlink("[22 juil., « Retour \\[de\\] voyage »](maurice-mail:m9)")).toBe("22 juil., « Retour [de] voyage »");
  expect(ctx.unlink("[a\\](x)")).toBe("a\\");
  expect(ctx.unlink("[a\\\\b](x) and [c](y)")).toBe("a\\b and c");
  expect(ctx.unlink("no link [here")).toBe("no link [here");
  // The former pattern took about a third of a second on this; the present one, under a millisecond.
  const trap = ("[" + "\\\\".repeat(2000) + " ").repeat(5);
  const t = performance.now();
  expect(ctx.unlink(trap)).toBe(trap);
  expect(performance.now() - t).toBeLessThan(100);
});
