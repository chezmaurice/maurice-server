// Narrowing a corpus search before the model reads it (20 September 2026).
//
// The numbers this exists for, measured on one real turn: a single search came
// to 3 233 tokens, of which 1 766 were bookkeeping; six of its ten hits were
// another passage of a document already in the list; and the two best hits of
// a search about the Galápagos were the very conversation asking the question.

import { describe, expect, test } from "bun:test";

const { narrowCorpusResults } = await import("../src/services/corpusResults");

function hit(extra: Record<string, unknown> = {}) {
  return {
    chunk_id: "c1",
    file_path: "/gardens/anna/notes/fr/chine.md",
    file_hash: "deadbeef".repeat(8),
    chunk_index: 0,
    total_chunks: 4,
    indexed_at: "2026-09-19T12:58:14.644216",
    embedding_model: "qwen3-embedding:0.6b",
    member_id: "anna",
    source: "garden-notes",
    source_type: "note",
    title: "Chine 2026",
    date: "2026-05-02",
    text: "Un itinéraire   en famille avec les enfants, trois semaines.",
    score: 0.61,
    ...extra,
  };
}

const parse = (t: string) => JSON.parse(t);

describe("what reaches the model", () => {
  test("only the fields a reader can act on", () => {
    const n = narrowCorpusResults({ results: [hit({ author: "Candide" })] }, "raw");
    const [row] = parse(n.text).results;
    expect(row).toEqual({
      source: "Chine 2026",
      kind: "note",
      when: "2026-05-02",
      who: "Candide",
      passage: "Un itinéraire en famille avec les enfants, trois semaines.",
      score: 0.61,
    });
    // Everything the index needs and a reader does not is gone.
    expect(n.text).not.toContain("deadbeef");
    expect(n.text).not.toContain("qwen3-embedding");
    expect(n.text).not.toContain("indexed_at");
    expect(n.text).not.toContain("member_id");
  });

  test("a book passage names its book, its author and its chapter", () => {
    const n = narrowCorpusResults({ results: [hit({
      source_type: "book", title: "Being You : A New Science of Consciousness", author: "Anil Seth",
      book_title: "Being You : A New Science of Consciousness (9780571337736)", chapter: "0012-3_ Phi", date: undefined,
    })] }, "raw");
    const [row] = parse(n.text).results;
    expect(row.source).toBe("Being You : A New Science of Consciousness");
    expect(row.who).toBe("Anil Seth");
    expect(row.chapter).toBe("0012-3_ Phi");
  });

  test("a passage is cut, not carried whole", () => {
    const long = "phrase. ".repeat(400);
    const [row] = parse(narrowCorpusResults({ results: [hit({ text: long })] }, "raw").text).results;
    expect((row.passage as string).length).toBeLessThan(760);
    expect(row.passage).toEndWith("…");
  });
});

describe("what is dropped", () => {
  test("the turn's own conversation, which the model is already holding", () => {
    const n = narrowCorpusResults(
      {
        results: [
          hit({ conversation_id: "here", file_path: "", source_type: "conversation", conversation_title: "Galápagos", score: 0.72 }),
          hit({ conversation_id: "elsewhere", file_path: "", source_type: "conversation", conversation_title: "Malgas", score: 0.69 }),
        ],
      },
      "raw",
      { conversationId: "here" },
    );
    const rows = parse(n.text).results;
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe("Malgas");
  });

  test("passages of a document already listed", () => {
    const chunks = [0, 1, 2, 3].map((i) => hit({ chunk_id: `c${i}`, chunk_index: i, score: 0.61 - i / 100, text: `passage ${i}` }));
    const other = hit({ file_path: "/gardens/anna/notes/fr/autre.md", title: "Autre", score: 0.56 });
    const n = narrowCorpusResults({ results: [...chunks, other] }, "raw");
    const rows = parse(n.text).results;
    expect(rows).toHaveLength(2);
    expect(rows[0].passage).toBe("passage 0"); // the best of the four
    expect(rows[1].source).toBe("Autre");
  });

  test("hits too weak to be an answer, and hits far below the best one", () => {
    const rows = parse(
      narrowCorpusResults(
        {
          results: [
            hit({ chunk_id: "a", file_path: "/a", title: "Fort", score: 0.78 }),
            hit({ chunk_id: "b", file_path: "/b", title: "Proche", score: 0.71 }),
            hit({ chunk_id: "c", file_path: "/c", title: "Loin", score: 0.60 }), // > floor, but far below the best
            hit({ chunk_id: "d", file_path: "/d", title: "Bruit", score: 0.48 }), // below the floor
          ],
        },
        "raw",
      ).text,
    ).results;
    expect(rows.map((r: any) => r.source)).toEqual(["Fort", "Proche"]);
  });

  test("a search that found only weak things comes back empty", () => {
    // What "Scoodle Plantyn Capture" did on 21 September 2026: nothing in the
    // corpus answers it, and five sources came back anyway — April's agendas,
    // a conversation about dreams — every one of them between 0.411 and 0.514,
    // drawn as cards under the reply. Below the floor there is no best hit,
    // only the least distant one, and the reply is better off without it.
    const n = narrowCorpusResults(
      {
        results: [
          hit({ chunk_id: "a", file_path: "/a", title: "Lundi 20 avril 2026", score: 0.427 }),
          hit({ chunk_id: "b", file_path: "/b", title: "Jeudi 16 avril 2026", score: 0.423 }),
          hit({ chunk_id: "c", file_path: "/c", title: "Récits de rêves récents", score: 0.411 }),
        ],
      },
      "raw",
    );
    const out = parse(n.text);
    expect(out.results).toEqual([]);
    expect(out.note).toContain("nothing in the corpus");
    expect(n.rows).toEqual([]); // and no card is drawn either
  });

  test("five sources at most, and it says how many more there were", () => {
    const many = Array.from({ length: 9 }, (_, i) =>
      hit({ chunk_id: `k${i}`, file_path: `/f${i}`, title: `Doc ${i}`, score: 0.72 - i / 1000 }));
    const n = narrowCorpusResults({ results: many }, "raw");
    const out = parse(n.text);
    expect(out.results).toHaveLength(5);
    expect(out.more_found).toBe(4);
    expect(n.total).toBe(9);
    expect(n.rows).toHaveLength(5); // and the cards show the same five
  });
});

test("an unrecognised payload is handed back as it came", () => {
  expect(narrowCorpusResults({ rows: [] }, "the raw text").text).toBe("the raw text");
  expect(narrowCorpusResults(null, "the raw text").text).toBe("the raw text");
});

test("an empty result set says so rather than saying nothing", () => {
  const out = JSON.parse(narrowCorpusResults({ results: [] }, "raw").text);
  expect(out.results).toEqual([]);
  expect(out.note).toContain("nothing in the corpus");
});

describe("the people layer, a lookup on its own scale", () => {
  const person = (name: string, score: number) =>
    hit({ file_path: `/gardens/anna/people/fr/${name}-fiche.md`, source: "garden-fiches", source_type: "fiche", collection: "people", title: name, score });

  test("the right person under the general floor is kept, a close namesake with him; noise is not", () => {
    // "Thomas", 27 September 2026: his fiche at 0.487 was dropped under 0.53.
    const results = [person("thomas-de-villers", 0.487), person("colette-martin", 0.439), person("karim", 0.286)];
    expect(narrowCorpusResults({ results }, "raw").rows).toHaveLength(0);
    expect(narrowCorpusResults({ results }, "raw", { people: true }).rows.map((r: any) => r.title)).toEqual(["thomas-de-villers", "colette-martin"]);
  });

  test("a role nobody holds finds nobody", () => {
    const results = [person("monique-simon", 0.300), person("corinne-salmon", 0.286)];
    expect(narrowCorpusResults({ results }, "raw", { people: true }).rows).toHaveLength(0);
  });

  test("two close candidates are both handed over, for the summaries to tell apart", () => {
    // "Mon comptable" on Qwen3-Embedding 8B, 17 November 2026.
    const results = [person("celine", 0.530), person("samia-cherif", 0.516), person("barbara", 0.475), person("livia", 0.43)];
    expect(narrowCorpusResults({ results }, "raw", { people: true }).rows.map((r: any) => r.title)).toEqual(["celine", "samia-cherif", "barbara"]);
  });
});

describe("the floor follows the embedding model that made the hits", () => {
  const bge = (title: string, score: number) =>
    hit({ chunk_id: title, file_path: `/gardens/marit/notes/en/${title}.md`, title, score, embedding_model: "bge-multilingual-gemma2" });

  test("on the hosted households' model, the right note is kept at the score it gets there", () => {
    // "Where are we with the kitchen renovation?", the demonstration household, 17 December 2026.
    const results = [bge("kitchen-renovation", 0.374), bge("kitchen-quotes", 0.325), bge("home", 0.291)];
    const n = narrowCorpusResults({ results }, "raw");
    expect(n.rows.map((r: any) => r.title)).toEqual(["kitchen-renovation", "kitchen-quotes"]);
    expect(parse(n.text).note).toBeUndefined();
  });

  test("and what the index does not hold is still nothing", () => {
    // "Where are we with the bathroom renovation?": the kitchen's note, 0.282.
    const n = narrowCorpusResults({ results: [bge("kitchen-renovation", 0.282), bge("kitchen-quotes", 0.246)] }, "raw");
    expect(n.rows).toEqual([]);
    expect(parse(n.text).note).toBe("nothing in the corpus answers this");
  });

  test("a model nobody measured keeps the general floor", () => {
    const other = (score: number) => hit({ score, embedding_model: "some-new-model" });
    expect(narrowCorpusResults({ results: [other(0.374)] }, "raw").rows).toEqual([]);
    expect(narrowCorpusResults({ results: [hit({ score: 0.374 })] }, "raw").rows).toEqual([]);
  });
});
