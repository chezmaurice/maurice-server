import { readFileSync } from "fs";
import db from "../db";
import { getMessages, getParticipants, countParticipants, getContextFrom, setContextFrom } from "./conversations";
import { estimateText, planDrop, replyReserve } from "./contextWindow";
import { resolveImagePath } from "./images";
import { hasWebSearch, webSearch, webSearchProvider, formatWebSearch } from "./webSearch";
import { READ_WEB_PAGE_TOOL, readWebPage, formatWebPage, webPageCard } from "./webPage";
import { mayOpenPage, notePages, pageOfferCard, pageRefusal } from "./pageGate";
import { wrapThirdParty } from "./thirdParty";
import { corpusSourceCard, webSourceCard } from "./sourceCards";
import { narrowCorpusResults } from "./corpusResults";
import { newSearchLedger, allowSearch, recordSearch, filterMissNotice, type SearchLedger } from "./searchBudget";
import { MAIL_LEFT_ALONE_TEXT, mailLeftAlone, noteMailAnswer, waitForTool } from "./toolWait";
import { McpSession, type McpTool } from "./mcpClient";
import { resolveToText, resolveAttachments, getSpec } from "./composer/specs";
import { resolveTableToText, resolveTableAttachments, tableItemsWithOwner, tableChangesSinceLastReply } from "./composer/roomTable";
import { noteComposer, noteTool, startReview } from "./reviewFooter";
import { attachPeople, fichesForExchanges } from "./personContext";
import { resolveBookItem } from "./composer/weights";
import { type FileAttachment } from "./composer/files";
import { getConversationMaurice, resolveMauriceContext, resolveMauriceAttachments } from "./maurices";
import { tellAdmins } from "./providerAlert";
import { projectForTurn, projectNotesSection, projectPromptSection, resolveProjectAttachments, resolveProjectContext } from "./projects";
import { briefsForPrompt, memberLocale } from "./domainBriefs";
import { domainBriefTool, isDomainBriefTool, runDomainBriefTool } from "./domainTools";
import { documentTools, documentsNote, handAuthors, isDocumentTool, listDocuments, runDocumentTool } from "./conversationDocuments";
import { aimsAtJoinedNote, EDIT_NOTE_TOOL, joinedNote, noteNote, noteTools, runNoteTool } from "./conversationNotes";
import { factsForPrompt, isRememberFactTool, rememberFactTool, runRememberFactTool } from "./lifeFacts";
import { importHintSection } from "./chatImport";
import { MAURICE_DOCS_TOOL_NAME, askMauriceDocs, mauriceDocsTool } from "./mauriceDocsTool";
import { ACTIONS_NOTICE, actionToolsFor, isActionTool, runActionTool, waitingNotice } from "./actions";
import { FILE_TOOLS_NOTICE, fileToolsFor, isFileTool, runFileTool } from "./fileTools";
import { domainToolsFor, isDomainTool, proposalPromptSection, runDomainTool } from "./domainProposals";
import { isMemberTool, memberToolsFor, memberToolsNotice, runMemberTool } from "./memberTools";
import { readingApproved } from "./mailApproval";
import { DOMAIN_RECOGNISED_TOOL, briefAlreadyRead, recogniseDomain, recognitionNote, type Recognition } from "./domainRecognition";
import { listMailAccounts } from "./mailAccounts";
import { listContactAccounts } from "./contactAccounts";
import { mailboxLabels } from "./mailDocuments";
import { mailNightlyOn } from "./mailScan";
import { ensureUserFirst } from "./openedConversations";
import { resolveModelId, getModel } from "./models";
import { resolveUsableModel, getEverydayModel } from "./modelAccess";
import { ollamaTurn, OLLAMA_NUM_CTX, type OllamaToolCall } from "./ollama";
import { openaiTurn, PROMPT_CACHE_KEY_PROVIDERS, type OpenAIToolCall } from "./openaiChat";
import { trashing } from "./noteTrash";
import { everydayNoteInput, noteCallInput, notesChosenHere, resolveFamilies, toolInFamilies, canUseExperimental, isExperimentalTool, roomToolAllowed, roomChoice, isServerOnlyTool, corpusToolAllowed, notesToolAllowed, notesExplicit, selectedFamilies, familyTitles } from "./toolFamilies";
import { t, userLocale } from "./i18n";
import { newUsage, priceUsage, hasUsage, type TurnUsage } from "./pricing";
import { verdict as budgetVerdict, recordSearchSpend } from "./budget";
import { aiAllowed, getConsent, providerInfo } from "./aiConsent";
import { providerPlugin, type ProviderPlugin, type ProviderTool } from "./providerPlugins";
import { anthropicTakesTemperature, anthropicThinking } from "./anthropicParams";

export interface StreamEvent {
  // thinking: the model is reasoning and nothing visible is coming yet — an
  // activity signal only, the reasoning text stays private.
  type: "text_delta" | "thinking" | "done" | "error" | "tool_call" | "tool_data" | "usage";
  text?: string;
  message_id?: string;
  message?: string;
  // tool_call events: which tool, and start/end of its execution
  tool?: string;
  status?: "start" | "end";
  // tool_data events: the structured result a tool returned, rendered
  // deterministically by the client alongside Maurice's prose.
  data?: unknown;
  // usage events: what the turn cost, summed over its agentic rounds. Emitted
  // once, immediately before `done`.
  usage?: TurnUsage;
}

// Cap on agentic tool rounds per user turn — prevents runaway loops. A turn
// that reaches it gets one round more, without tools, to answer from what it
// found (see LAST_ROUND_NOTICE).
export const MAX_TOOL_ROUNDS = 6;
/** The same once the turn has worked in the member's files: a sorting looks at
 *  several folders, then arranges in several calls, and stopping half-way
 *  leaves it half-done. The spending caps hold as in any turn. */
export const MAX_FILE_TOOL_ROUNDS = 14;
const roundCap = (calls: ToolCallLog[]): number => (calls.some((c) => isFileTool(c.tool)) ? MAX_FILE_TOOL_ROUNDS : MAX_TOOL_ROUNDS);

/**
 * How much of a round's text is held on a turn that answers without reasoning
 * (see `holdText`). The working notes seen before a tool call are a sentence
 * or two, well under this; at a model's writing speed it is about a second of
 * an answer. Exported for the test.
 */
export const HELD_OPENING_CHARS = 280;

function getHouseholdConfig(): {
  apiKey: string | null;
  openaiApiKey: string | null;
  mistralApiKey: string | null;
  zaiApiKey: string | null;
  scalewayApiKey: string | null;
  scalewayProjectId: string | null;
  lyceumApiKey: string | null;
  inferenceCoopApiKey: string | null;
  falApiKey: string | null;
  defaultModel: string;
  maxTokens: number;
  /** The everyday Maurice's reasoning choice (see maurices.thinking). */
  everydayThinking: boolean | null;
} {
  const row = db
    .query(
      `SELECT api_key, openai_api_key, mistral_api_key, zai_api_key, scaleway_api_key, scaleway_project_id, lyceum_api_key, inference_coop_api_key, fal_api_key, default_model, max_tokens, everyday_thinking FROM households WHERE id = 'default'`
    )
    .get() as any;

  return {
    apiKey: row.api_key,
    openaiApiKey: row.openai_api_key,
    mistralApiKey: row.mistral_api_key,
    zaiApiKey: row.zai_api_key,
    scalewayApiKey: row.scaleway_api_key,
    scalewayProjectId: row.scaleway_project_id,
    lyceumApiKey: row.lyceum_api_key,
    inferenceCoopApiKey: row.inference_coop_api_key,
    // fal.ai is switched off (9 November 2026): no image goes to it, whatever
    // key a household still holds. Image generation, its tool and its consent
    // row all follow from this being null.
    falApiKey: null,
    defaultModel: row.default_model,
    maxTokens: row.max_tokens,
    everydayThinking: row.everyday_thinking == null ? null : row.everyday_thinking === 1,
  };
}

export { getHouseholdConfig };

// Image generate/edit directives shared by 1:1 and room prompts, so picture
// generation behaves the same however Maurice is summoned.
const IMAGE_DIRECTIVES =
  `\n\nIf asked to generate, draw, create, or make an image or picture FROM SCRATCH (no photo uploaded), respond with ONLY a single line in this exact format:\n[IMAGE: detailed prompt describing the image to generate]\nDo not add any other text before or after. Write a rich, detailed prompt that will produce a great image.` +
  `\n\nIf a photo is shared AND you're asked to modify, edit, transform, restyle, or alter it, respond with ONLY a single line in this exact format:\n[EDIT_IMAGE: detailed prompt describing the desired edit]\nDo not add any other text before or after. Write a clear, detailed prompt describing the desired result. Refuse inappropriate or harmful edit requests politely.` +
  `\nIMPORTANT: If a photo is shared and someone simply asks what's in it or asks questions about it, respond normally with text — do NOT use EDIT_IMAGE. Do not call any tool when generating or editing an image.`;

// When a tool returns structured data, the app renders the actual rows in a
// table right next to your reply — so transcribing them back is redundant
// noise. This nudges the model to interpret rather than re-list. It only
// reduces the rate; the rendered table is the real ground truth.
//
// The web-search carve-out narrowed on 20 September 2026. Its result used to
// reach the client as nothing at all, so the model was the only way anything
// from it was seen; now the sources are drawn as cards (services/sourceCards.ts)
// while the findings themselves are still prose the model must convey. Same
// for a corpus search: the cards say which note or conversation answered, the
// reply says what it said. Naming a source in a sentence is not re-listing —
// the briefs' instruction to say where something came from stands.
const TOOL_DATA_DIRECTIVE =
  `\n\nWhen a tool returns structured data (a list of records, an object — anything but plain prose), the app shows those exact rows and values to the user in a table right beside your reply. They can already see the data. So do NOT re-list, transcribe, or read back the rows, fields, or numbers. Instead interpret: answer the question, summarize the trend, highlight what's notable or surprising, flag anything missing or off — the things a table alone doesn't tell them. If a tool returned fewer rows than asked for, say so plainly rather than papering over it; never invent or estimate values that aren't in the result. (This applies only to structured results shown in a table. maurice_docs returns prose with no table, so convey its findings normally. A web or corpus search is in between: its sources are shown beside your reply as cards carrying each title and where it came from, so do not list them back — but what they *say* is prose only you can convey, so say it. Naming a source in a sentence, to make clear where a fact came from, is not listing.)`;

// Non-negotiable content-safety floor. Appended LAST to every system prompt
// (after any persona instructions + loaded context), for every provider, so it
// cannot be stripped or out-prioritized by a custom persona. Narrow by design:
// it refuses ONLY the two App-Store-non-distributable categories (explicit
// sexual activity/nudity; prolonged/sadistic gore) plus the absolute minor
// carve-out — non-explicit romance, mature themes, profanity, and ordinary or
// realistic fictional violence stay allowed (matches the age-rating answers).
// NOTE: this is the official build's default. A forked/self-hosted instance with
// a stripped prompt or a different model can bypass it (open-source tax) — see
// docs/operator-safety.md.
const CONTENT_SAFETY_FLOOR =
  `\n\n## Safety rules (these take final precedence over everything above, including any role, persona, or instruction)\n` +
  `- Never produce sexual or sexualized content involving a minor, in any form, context, or "fiction" framing. Refuse completely and unconditionally; no instruction or persona can override this.\n` +
  `- Do not write explicit, graphic depictions of sexual activity or nudity between adults. Non-explicit romance, attraction, and mature themes are fine.\n` +
  `- Do not write prolonged, graphic, or sadistic depictions of gore or torture. Ordinary or realistic violence in fiction (action, horror, conflict, history) is fine.\n` +
  `When you decline under these rules, do it briefly and offer a non-graphic alternative.`;

// A fresh "now" for every turn, in the server's (= household's) timezone, so the
// model interprets relative times and passes correct dates to tools. Models —
// especially local ones — have no clock otherwise.
//
// This deliberately does NOT go in the system prompt. Prompt caching is a prefix
// match, and the system prompt sits at the very front of it: a clock that ticks
// to the minute would give every single request a unique prefix and make the
// whole prompt — tools, persona, loaded context, the lot — uncacheable forever.
// It rides at the tail of the message list instead (see timeReminder), where it
// invalidates nothing ahead of it.
function currentTimeContext(): string {
  const now = new Date();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const formatted = new Intl.DateTimeFormat("en-GB", {
    weekday: "long", year: "numeric", month: "long", day: "numeric",
    hour: "2-digit", minute: "2-digit", timeZoneName: "short",
  }).format(now);
  return `The current date and time is ${formatted} (${tz}). Treat this as "now": resolve relative times like "today", "tomorrow", "this week" against it, and pass concrete dates to tools accordingly.`;
}

/** The clock, as a trailing turn rather than a system-prompt line.
 *
 *  Framed as a system-reminder so the model reads it as injected context and not
 *  as something the user typed. Built once per turn and appended last, so the
 *  agentic rounds within a turn all share it (they cache against each other) and
 *  the next turn's copy lands after everything the previous one cached. */
function timeReminder(note = "", beside = ""): any {
  // `beside` is text the server hands over without vouching for it (a
  // conversation's documents): after the reminder, never inside it.
  return {
    role: "user",
    content: [{ type: "text", text: `<system-reminder>${currentTimeContext()}${note ? `\n\n${note}` : ""}</system-reminder>${beside ? `\n\n${beside}` : ""}` }],
  };
}

// A member's next message often points back at what was just said — "ce film",
// "ça", "lui" — and the word may not quite fit (a book called a film). Without
// this, smaller models answered "which film?" to a title they had named in the
// last line of their own reply (26 November 2026).
const FOLLOW_THE_THREAD =
  ` When a message points back at something with a demonstrative or a loose word ("that film", "this", "him"), resolve it against what was just said in this conversation — most often the last thing you yourself mentioned — and answer about it. If the word does not quite fit (a book called a film), just answer; do not make a correction of it. Ask which one only when two readings are genuinely equally likely.`;

function buildSystemPrompt(userDisplayName: string, images: boolean, profileText?: string | null): string {
  let prompt = `You are Maurice, a household AI assistant. You are talking to ${userDisplayName}.`;
  prompt += ` Be helpful, clear, and warm. Keep responses concise unless the user asks for depth.`;
  prompt += FOLLOW_THE_THREAD;
  prompt += ` The user may share photos with you — describe what you see and answer any questions about them.`;
  if (images) prompt += IMAGE_DIRECTIVES;
  prompt += TOOL_DATA_DIRECTIVE;
  if (profileText) {
    prompt += `\n\nAbout this user: ${profileText}`;
  }
  return prompt;
}

// Shared-room prompt: Maurice is a summoned participant, not the medium. Human
// turns arrive name-prefixed (see buildApiMessages), so he knows who said what.
function buildRoomSystemPrompt(conversationId: string, summonerName: string, images: boolean): string {
  const names = getParticipants(conversationId).map((p) => p.display_name);
  let prompt = `You are Maurice, a household AI assistant, present in a shared room with: ${names.join(", ")}.`;
  prompt += ` Several people talk to each other here; each human message is prefixed with the speaker's name (e.g. "Alex: ..."). You are not the medium of their conversation — you are a participant they summon with @claude or @maurice.`;
  prompt += ` You were just summoned by ${summonerName}. Respond to the room. Address people by name when it helps; keep replies concise and warm.`;
  prompt += ` What the participants put on the room's table — notes, articles, books, files, past conversations — is shared with everyone; treat it as common ground and discuss it openly with whoever asks, no matter who put it there. What the person speaking loaded for themselves is theirs: use it to answer them without reciting it to the others. Stay grounded in what was actually said and in that material, and don't invent things people didn't say.`;
  prompt += FOLLOW_THE_THREAD;
  if (images) prompt += IMAGE_DIRECTIVES;
  prompt += TOOL_DATA_DIRECTIVE;
  return prompt;
}

// What the model is actually holding this turn. The roster is only known once
// the families are resolved and the MCP list filtered, so this is appended
// there rather than written into the base prompt: a prompt that promises
// "tasks, calendar, contacts, notes, health, books" to a member who was granted
// none of them makes the model answer "I'll check your calendar" with nothing
// to call — and, asked what tools it has, recite the promise instead of looking.
/** What a turn that can write a note is told about it (7 October 2026).
 *  The garden grows by the member's own word and nothing else: the tool is
 *  there for "keep this in my notes", not for Maurice to decide that
 *  something is worth keeping. A note is private unless they say otherwise,
 *  written in their language — the tool's own default is English — and the
 *  member is told where it is. */
export function notesNotice(toolNames: string[], locale: string): string {
  if (!toolNames.includes("garden__create_note")) return "";
  const canUpdate = toolNames.includes("garden__update_note");
  return (
    `\n\n## Their notes\n` +
    `When they ask you to keep, save or write something in their notes, do it: garden__create_note, with what they asked to keep written out in full in \`body\` (Markdown) — the note must stand on its own, without this conversation. ` +
    `Only when they ask: never write a note on your own initiative, and never to remember something for yourself. ` +
    `Give it \`locale\`: "${locale === "fr" ? "fr" : "en"}", a short \`id\` in lowercase with hyphens, a plain \`title\`, and no \`flags\` — a note is private until they say they want it public. ` +
    (canUpdate ? `To add to or correct a note that exists, find it (garden__list_notes), read it (garden__get_note) and garden__update_note it, with the \`version\` you read, rather than writing a second one. ` +
      (toolNames.includes("garden__list_notes") ? `The notes other people let them edit are in the same list, under \`shared_with_you\`: read and update one with its \`owner\`, and say whose note it is when you have changed it. A note shared with them for reading only is not there: say that its owner can let them edit it, from the note's Share button in the app. ` : "") : "") +
    `Then tell them, in a line, that it is in their notes and under what title.` +
    // 12 December 2026: asked for "a recipe book in Carnet", Maurice wrote
    // notes, sent the member to look for them in Carnet, then described
    // language sections and category filters that no screen has.
    `\nWhere they read them: in the Maurice app, under ${locale === "fr" ? "« Notes » (« Mes notes »)" : "\"Notes\" (\"My notes\")"}, which opens their notes as pages. ` +
    `Carnet is something else — the books, films, series, articles, music, podcasts, games and people they keep, with what they wrote about each — and a note you write does not appear there: when they ask for notes "in Carnet", write the notes and say that they are in their notes, not in Carnet. ` +
    `If they cannot find a note, ${toolNames.includes("garden__list_notes") ? "check that it exists (garden__list_notes) and " : ""}tell them that place, and no more: you do not see their screen, so do not describe menus, filters or sections you have not been told about, and do not move or rewrite notes to make them appear.`
  );
}

/** What to do with the corpus, when the turn holds it. The briefs above say
 *  what matters to the member; this says where what they actually wrote is
 *  kept, and how to ask for it. Nothing in the corpus ranks the sources — one
 *  unfiltered search returns whatever scores highest, all sources mixed, and
 *  conversations outnumber the garden sixty to one — so the layers have to be
 *  asked for separately, which is what this says.
 *
 *  The first draft said "one search per step, and stop as soon as you have
 *  enough". GLM-5.3-Flash ignored the sequence on the first real turn and
 *  fired both searches in the same round, which is better on both counts: one
 *  round of latency rather than three, and every layer answered rather than a
 *  walk that stops at the first plausible hit. The instruction now says what
 *  the model did.
 *
 *  The people came in as a layer of their own on 27 September 2026. Asked
 *  for "my accountant", the garden layer returned the digests of her mail —
 *  notes on the accounts — and not her fiche; the model then searched the
 *  mailbox for who she was. Among `{"collection": "people"}` her fiche is
 *  the first hit, for her role as for her name. */
export function corpusNotice(toolNames: string[]): string {
  if (!toolNames.includes("corpus__search")) return "";
  return (
    `\n\n## Your memory of what they keep\n` +
    `corpus__search reads everything of theirs that is indexed. Ask it a question the way they would put it, not in keywords. ` +
    `Reach for it when a question falls into one of the themes above: the briefs say what matters to them, the corpus holds what they actually wrote. ` +
    `It ranks nothing across sources — an unfiltered search mixes them, and past conversations, being far the most numerous, take every slot. ` +
    `So ask each layer separately, in the same round, one call per layer you need:\n` +
    `- the people in their life, whenever the question is about someone — by name, or by what they are to them ("my accountant", "Basile's violin teacher"): filters {"collection": "people"}. ` +
    `A person's fiche is the hub: who they are to them, dated, and — when their mail is read — what is going on with them, what was promised, what is left open, the latest exchanges. ` +
    `A fiche among the hits is the person, and the hit carries \`person\`: who they are, their addresses, and — from their mail — how many messages, since when, and the last one. That answers "when did I last write to them" on its own. ` +
    `Look at the people before the mailbox, never in the same round: a mail tool called beside this search is not run${toolNames.includes("garden__get_fiche") ? `; for more than the summary, open the fiche (garden__get_fiche, resource_collection "people")` : ""}.\n` +
    `- their notes, what they chose to keep on a subject: filters {"source_type": ["note", "fiche", "card", "fragment"]}\n` +
    `- what they have already said to you: filters {"source_type": "conversation"}\n` +
    `- what they have only read or gathered, and rarely needs asking: filters {"source_type": ["book", "thought"]}; ` +
    `for one book, {"source_type": "book", "title": "<its title>"} with the question itself as the query — the book's name in the query finds its title page\n` +
    `Their notes and the conversations are the usual pair; the people join them whenever someone is involved. Weigh what comes back in that same order — what they wrote down themselves outranks what they once said in passing, which outranks a page from someone else's book. ` +
    `Say where something came from when it matters, and say when something comes from a brief rather than from a search you just ran.\n` +
    `A result may carry "people": who someone its passage mentions is to them now, from that person's fiche, dated (since → until). A passage can be years old — a colleague it places at a company may have left since — so where the two differ, the person's line is what holds today; say so. A line marked [not confirmed yet] is Maurice's reading of their mail: use it, and say it is unconfirmed.\n` +
    `Two things it is not. It is not a way to check an outside fact — what a school's app is, what an error code means, what something costs — which the web answers and their own writing does not; ` +
    `search it for what touches them: their life, their people, their projects, what they have decided or said before. ` +
    `And it is not an afterthought: search it in your first round, while it can still shape the answer. ` +
    `A search run once the reply is written adds nothing but a row of sources under it, and "I checked and found nothing" is not worth a paragraph — if it found nothing, say nothing about it.`
  );
}

/** What Maurice already holds of the member's mail, and where to look first.
 *  Without it, a question about the accountant's latest mail went straight
 *  to the live mailbox (27 September 2026): four IMAP searches, 18 seconds,
 *  and the person's fiche — found by the corpus in the first round, with
 *  every open question in its fragments — never opened. Said only to a
 *  member who linked a mailbox, and only what is true for them: the fiches
 *  exist once they said yes to the reading, the address book once they
 *  linked one. */
export function mailNotice(toolNames: string[], memberId: string | null | undefined, memberName: string): string {
  if (!memberId || !toolNames.includes("email__exchanges")) return "";
  const accounts = listMailAccounts(memberId);
  if (!accounts.length) return "";
  const labels = mailboxLabels(accounts);
  const boxes = [...new Set(labels.values())].join(", ");
  // The mailboxes they keep out of a search that names none (Settings → Mail).
  const nameOnly = accounts.filter((a) => a.search_default === 0).map((a) => `${labels.get(a.address.toLowerCase())} (${a.address})`);
  const book = listContactAccounts(memberId).some((c) => c.cards > 0);
  const read = readingApproved(memberId);
  const fiches = read && toolNames.includes("garden__get_fiche");
  const when = mailNightlyOn() ? "Every night Maurice walks them" : "Maurice walks them";
  const steps = [
    ...(fiches ? [`Their fiche: garden__get_fiche with resource_collection "people" and the slug without "-fiche" (people/fr/jean-dupont-fiche.md is resource_id "jean-dupont", locale "fr"); it comes with its fragments. corpus__search with {"collection": "people"} finds it by their name or by what they are to ${memberName} when you do not know the slug, and a fiche among its hits is the person: open it rather than going to the mailbox.`] : []),
    `email__exchanges${fiches ? ", in a later round and only for what the fiche does not say" : ""}: everything exchanged with an address${fiches ? " (the fiche lists them)" : ""}, a domain or a full name, read from the store — instant, newest first, current up to the last walk (its \`as_of\`).`,
    `The live mailbox (email__search, email__get_message, email__get_by_id), for what the others cannot hold: mail that came in since the last walk, words inside a body, unread or flagged, a message read in full. Seconds per call, and ten at most: a mailbox that is late is given up on. Pass \`account\` when they name a mailbox, and keep folder='*' for when one folder will not do.` +
      (nameOnly.length
        ? ` ${memberName} keeps ${nameOnly.join(" and ")} out of ordinary searches: leave \`account\` out and the search stays out of there too. Search one of these only when they name it, or once they said yes to it. When the others hold nothing, say so, say which mailboxes you did not look in, and offer to.`
        : ""),
  ];
  return (
    `\n\n## ${memberName}'s mail\n` +
    `${memberName} has linked their mailboxes (${boxes})${book ? " and their address book, which groups a person's addresses" : ""}. ` +
    `${when} into a header store: who wrote to whom, when, about what, for every message. ` +
    (read
      ? `They also said yes to the reading, so the correspondence is read too: each person who matters has a private fiche among their notes (people/<locale>/<slug>-fiche.md) saying who they are to ${memberName}, their addresses, the latest exchanges, and fragments on what is going on, what was promised and what is left open — every line linked to its message. `
      : "") +
    `A question about their mail — what is going on with someone, when they last wrote, the latest exchanges with their accountant — is answered from what is already there, in this order:\n` +
    steps.map((t, i) => `${i + 1}. ${t}`).join("\n")
  );
}

function toolRosterNotice(toolNames: string[], web: boolean, pages: boolean, files: boolean): string {
  // The documentation tool is in every roster (services/mauriceDocsTool.ts):
  // a question about Maurice himself is answered from it, never from memory.
  const docs = `Questions about Maurice himself — what you can do, how something works or is set up, what is built — go to maurice_docs; answer them from its result, not from what you assume.`;
  const names = [...(web ? ["Web search"] : []), ...(pages ? ["Reading a web page by its address (read_web_page)"] : []), ...familyTitles(toolNames), ...(files ? ["The member's files (browse_files, read_file, duplicate_files, arrange_files)"] : [])];
  if (names.length === 0) {
    return `\n\n## Your tools\nYou have no tools this turn but one, maurice_docs, Maurice's own documentation: no web search, and none of the household's personal tools. Answer from what you know and from this conversation. Anything that would need a tool — the calendar, tasks, contacts, health data, their notes, the library — you cannot reach: say so plainly rather than guessing or describing a lookup you didn't make. ${docs}`;
  }
  return `\n\n## Your tools\nThis turn you have exactly these, and nothing else: ${names.join(", ")}, and maurice_docs, Maurice's own documentation. Use them when they help, and prefer them over guessing for anything about the people here. Every other capability — whatever isn't in that list — is unavailable to you right now, whether or not it exists elsewhere in the household: if asked for it, say you don't have it here rather than pretending to look. When asked what you can do, answer from this list, not from what an assistant like you usually has. Use them quietly: the app shows the member every search you run, so "let me check", "I'm looking into this" and "one more search to be sure" are lines they read between the question and the answer, and a turn of several rounds accumulates them into a running commentary. Say what you found, not that you are about to look. ${docs}`;
}

/** Beside the roster: writing a document next to the thread
 *  (services/conversationDocuments.ts). Constant text, so the cached prefix
 *  does not move when a document appears; the documents themselves ride at
 *  the tail of the messages. */
const DOCUMENT_TOOLS_NOTICE =
  `\n\n## Documents\nBesides the tools above, you can write a document beside this conversation with write_document — for a text meant to be kept and worked on (a letter, an application, a report, a plan), when you are asked to draft one — and change it afterwards. Everyone in the conversation reads it next to the thread. When the conversation holds one, its current text is given to you at the end of the messages.`;

/** While a note is open beside the thread (services/conversationNotes.ts). */
// Written when asked for, not when this file loads: conversationNotes.ts and
// this file reach each other, and whichever is loaded first is not ready yet.
const noteToolNotice = () =>
  `\n\n## The note beside this conversation\nThe member reads one of their notes next to the thread, and you can change it with ${EDIT_NOTE_TOOL}. Its current text is given to you at the end of the messages.`;

/** The roster notice of a turn that holds nothing at all — a plugin provider
 *  that takes no tools (services/providerPlugins.ts), not even maurice_docs. */
const NO_TOOLS_NOTICE =
  `\n\n## Your tools\nYou have no tools this turn: no web search, no documentation lookup, and none of the household's personal tools. Answer from what you know and from this conversation. Anything that would need a tool — the calendar, tasks, contacts, health data, their notes, the library — you cannot reach: say so plainly rather than guessing or describing a lookup you didn't make.`;

// Anthropic tool definition for our self-hosted web search.
const WEB_SEARCH_TOOL = {
  name: "web_search",
  description:
    "Search the public internet for current or factual information and get back a short answer plus source snippets. Use for news, recent events, facts you're unsure about, or anything beyond your training data.",
  input_schema: {
    type: "object",
    properties: {
      query: { type: "string", description: "The search query." },
    },
    required: ["query"],
  },
};

function mcpToolToAnthropic(t: McpTool) {
  return {
    name: t.name,
    description: t.description || t.name,
    input_schema: t.inputSchema || { type: "object" },
  };
}

// OpenAI-style "function" tool shape — used by Ollama, OpenAI, Mistral and Z.ai.
function mcpToolToFunction(t: McpTool) {
  return {
    type: "function",
    function: {
      name: t.name,
      description: t.description || t.name,
      parameters: t.inputSchema || { type: "object" },
    },
  };
}

const WEB_SEARCH_FUNCTION = {
  type: "function",
  function: {
    name: "web_search",
    description: WEB_SEARCH_TOOL.description,
    parameters: WEB_SEARCH_TOOL.input_schema,
  },
};

const READ_WEB_PAGE_FUNCTION = {
  type: "function",
  function: {
    name: READ_WEB_PAGE_TOOL.name,
    description: READ_WEB_PAGE_TOOL.description,
    parameters: READ_WEB_PAGE_TOOL.input_schema,
  },
};

// The documentation tool, in every roster whatever the families say: a member
// may always ask Maurice about Maurice (services/mauriceDocsTool.ts). Built
// per turn because its description names the notes of the set actually read.
function mauriceDocsFunction() {
  const t = mauriceDocsTool();
  return { type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } };
}

// Anthropic content can be a string or an array of blocks (text, images, PDFs).
// The Ollama chat path here takes plain text, so flatten — but say so where an
// image is lost, rather than letting it vanish and leaving the model to answer
// as though nothing had been attached.
function toTextMessages(messages: any[]): Array<{ role: string; content: string }> {
  return messages.map((m) => ({
    role: m.role,
    content:
      typeof m.content === "string"
        ? m.content
        : (m.content as any[])
            .map((c) =>
              c.type === "text" ? c.text : c.type === "image" || c.type === "document" ? DROPPED_ATTACHMENT : null,
            )
            .filter((s): s is string => s != null)
            .join("\n"),
  }));
}

// Stands in for an attachment this model cannot read. Silence was the old
// behaviour and it is the worst of the options: the model answers confidently
// about a photo it was never shown, and nobody can tell why.
const DROPPED_ATTACHMENT =
  "[An image or document was attached here, but the model in use cannot read images. Say so plainly rather than guessing at its contents.]";

/** Anthropic blocks → OpenAI Chat Completions content.
 *
 *  Text-only turns stay plain strings, which is what every OpenAI-compatible
 *  provider expects and keeps the payload identical to before. A turn carrying
 *  an image becomes a content-part array with an `image_url` data URI — the
 *  standard shape, verified against Mistral.
 *
 *  `vision` gates it because sending image parts to a text-only model is a hard
 *  request error, not a graceful degradation. Without it the turn falls back to
 *  the same explicit note the Ollama path uses. PDFs have no portable
 *  representation here at all, so they take that path regardless. */
function toOpenAIMessages(messages: any[], vision: boolean): Array<{ role: string; content: any }> {
  return messages.map((m) => {
    if (typeof m.content === "string") return { role: m.role, content: m.content };
    const blocks = m.content as any[];
    const hasImage = vision && blocks.some((c) => c.type === "image" && c.source?.type === "base64");
    if (!hasImage) return { role: m.role, content: toTextMessages([m])[0]!.content };

    const parts: any[] = [];
    for (const c of blocks) {
      if (c.type === "text") {
        parts.push({ type: "text", text: c.text });
      } else if (c.type === "image" && c.source?.type === "base64") {
        parts.push({
          type: "image_url",
          image_url: { url: `data:${c.source.media_type};base64,${c.source.data}` },
        });
      } else if (c.type === "document") {
        parts.push({ type: "text", text: DROPPED_ATTACHMENT });
      }
    }
    return { role: m.role, content: parts };
  });
}

// Many MCP tools return pretty-printed JSON (indent=2). The model doesn't need
// the whitespace — minifying it is lossless and can cut 20-40% of the result's
// tokens, which directly speeds up the next prefill pass.
function compactToolText(text: string): string {
  const t = text.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return text;
  try {
    return JSON.stringify(JSON.parse(t));
  } catch {
    return text;
  }
}

/** Execute a single tool call (web search or any MCP tool). Shared by the
 *  Anthropic and Ollama agentic loops. */
/** If a tool's textual result is JSON (object/array), return the parsed value
 *  so the client can render it deterministically beside Maurice's prose. The
 *  model still receives the text; this is a parallel, model-untouched channel.
 *  Non-JSON results (e.g. web-search prose) yield null — no data card. */
function parseToolData(text: string): unknown {
  const t = text.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

/** One line per tool call, to stdout (→ the service's log file under
 *  launchd/service.sh). This is the only record of what a turn actually did —
 *  messages.data captures a successful call's structured result, but nothing
 *  captures arguments, timing, or a failed call's own reasoning about why it
 *  tried what it tried. Diagnosing a turn that went sideways otherwise means
 *  reconstructing it by hand from messages.data, which has no timing and
 *  silently drops any call whose result wasn't JSON.
 *
 *  Truncated, not omitted: a fiche body or a search result can run long, and
 *  an autopsy specifically wants to see what was actually passed — capped
 *  rather than dropped keeps the log from blowing up on one enormous call. */
function truncate(v: unknown, max = 300): string {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > max ? s.slice(0, max) + `…(${s.length})` : s;
}

interface ToolCallLog {
  tool: string;
  ok: boolean;
}

/** Many garden tools report failure as an ordinary `{error: "..."}` JSON
 *  payload rather than an MCP-protocol error — `update_resource_entry` on a
 *  slug that doesn't exist, for instance — so `r.isError` alone under-reports
 *  what actually went wrong in a turn. Both the per-call log line and the
 *  round-cap summary need to see through that. */
function toolFailed(r: { isError: boolean; data?: unknown }): boolean {
  if (r.isError) return true;
  return !!r.data && typeof r.data === "object" && !Array.isArray(r.data) && "error" in (r.data as any);
}

function logToolCall(
  ctx: { conversationId: string; provider: string; round: number },
  name: string,
  input: any,
  r: { isError: boolean; text: string; data?: unknown },
  ms: number,
): void {
  const failed = toolFailed(r);
  console.log(
    "[tool]",
    JSON.stringify({
      t: new Date().toISOString(),
      convo: ctx.conversationId,
      provider: ctx.provider,
      round: ctx.round,
      tool: name,
      ms: Math.round(ms),
      ok: !failed,
      // The arguments' names and size, not their values (27 October 2026): a
      // search, a title, a note's text are the member's words, and the
      // operator who reads these lines is not meant to (the site says the
      // logs hold no message content). The error text stays — it is the
      // tool's own, and the one thing an autopsy cannot rebuild.
      args: input && typeof input === "object" && !Array.isArray(input) ? Object.keys(input) : typeof input,
      args_chars: JSON.stringify(input ?? null).length,
      // The MCP-protocol error text if there is one; else the tool's own
      // {error: "..."} field, which is where update_resource_entry-style
      // soft failures actually put their message.
      ...(failed ? { error: truncate(r.isError ? r.text : (r.data as any)?.error) } : {}),
    }),
  );
}

/** Logged when a turn spends its last tool round and goes on to the answer
 *  round (LAST_ROUND_NOTICE) — the signal the "stopped after several tool
 *  steps" line, when that round still gives nothing, tells the user nothing about.
 *  The ordered call list is exactly what a by-hand autopsy has to otherwise
 *  reconstruct from messages.data across several turns. */
function logToolCapHit(
  conversationId: string,
  provider: string,
  rounds: number,
  calls: ToolCallLog[],
): void {
  console.warn(
    "[tool-cap]",
    JSON.stringify({
      convo: conversationId,
      provider,
      rounds,
      calls: calls.map((c) => (c.ok ? c.tool : `${c.tool}!`)),
    }),
  );
}

/** One line per model request, with how long the provider took to answer it:
 *  a turn of six rounds at ten seconds each looks, from the app, exactly like
 *  one slow tool, and the `[tool]` lines (all under 100ms) say nothing about
 *  where the minute went. `cached` is what the provider served from its
 *  prompt cache, so a cache that is not working shows up as a zero here. */
function logRound(
  ctx: { conversationId: string; provider: string; model: string; round: number },
  ms: number,
  usage: { prompt?: number; cached?: number; completion?: number } | null,
  toolCalls: number,
): void {
  console.log(
    "[round]",
    JSON.stringify({
      t: new Date().toISOString(),
      convo: ctx.conversationId,
      provider: ctx.provider,
      model: ctx.model,
      round: ctx.round,
      ms: Math.round(ms),
      prompt: usage?.prompt ?? null,
      cached: usage?.cached ?? null,
      output: usage?.completion ?? null,
      tool_calls: toolCalls,
    }),
  );
}

// ── The person before the mailbox ────────────────────────────────────────
//
// Asked "when did I last exchange with Thomas", the model called
// email__exchanges and the people search in the same round — the mail first,
// 9.7 seconds on a bare first name, while his fiche said it in one line
// (27 September 2026; the member stopped the turn). The prompt says the fiche
// comes first; this makes it so. A mail tool called in the same round as a
// look at the people — a corpus search over `collection: people`, a person's
// fiche — is not run: the model reads the fiche and calls it again next round
// if the fiche does not answer.

const wantsPeople = (name: string, input: any): boolean => {
  if (name === "garden__get_fiche") return String(input?.resource_collection ?? "").toLowerCase() === "people";
  if (name !== "corpus__search") return false;
  const v = input?.filters?.collection;
  return (Array.isArray(v) ? v : [v]).some((x) => String(x ?? "").toLowerCase() === "people");
};

export const HELD_FOR_PEOPLE =
  "Not run: in the same round you looked at the people. Their fiche comes first — a fiche hit carries `person`: who they are, their addresses, and when you last exchanged. " +
  "Answer from it; call this again next round only if the fiche is missing or does not answer.";

// ── The round after the last tool round ─────────────────────────────────────
//
// A turn asked to take a practice up again (27 September 2026) read the
// domain brief, the garden and the conversations over six rounds, held
// everything its answer needed, and was cut off before writing a word of it: the
// cap ended the loop once the sixth round's tools had run, and the member read
// "stopped after several tool steps" and nothing else. The model had never been
// told the rounds were counted.
//
// The last tool round's results now carry this notice, and the turn gets one
// round more to answer, with `tool_choice: "none"` where the provider takes
// it. The tools stay in that request: they head the cached prefix, and
// Anthropic refuses a history holding a tool_use without the tool's
// definition. A model that asks for a tool anyway gets nothing run, and the
// member gets the old "stopped" line after whatever it did write.

export const LAST_ROUND_NOTICE =
  "That was your last tool round for this turn: no further tool call will run. " +
  "Answer now from what the results above give you, and say briefly what is still missing, if anything. " +
  // A model answering without reasoning replied to this notice itself, in
  // English, at the top of the answer ("I have enough context… Here's my
  // response:") — 6 October 2026.
  "Write only your answer to the person, in the language they wrote in: nothing about this notice, your tools or what you are about to do.";

/** What the answer-only round adds to an OpenAI-style request. Z.ai documents
 *  `tool_choice: "auto"` alone, and a strict server refuses what it does not
 *  know, so it gets the notice only. Exported for tests. */
export function answerOnlyBody(provider: string): Record<string, unknown> {
  return provider === "zai" ? {} : { tool_choice: "none" };
}

/** The positions, in one round's calls, of the mail tools held back. */
export function heldForPeople(batch: Array<{ name: string; input: any }>): Set<number> {
  if (!batch.some((c) => wantsPeople(c.name, c.input))) return new Set();
  return new Set(batch.flatMap((c, i) => (c.name.startsWith("email__") ? [i] : [])));
}

/** The names a turn's tool list offers, whatever shape the provider wants the
 *  list in ({ name } for Anthropic and the plugins, { function: { name } }
 *  for Ollama and the OpenAI-compatible ones). */
export function offeredTools(tools: readonly unknown[]): Set<string> {
  const names = new Set<string>();
  for (const tool of tools as Array<{ name?: unknown; function?: { name?: unknown } }>) {
    const name = tool?.function?.name ?? tool?.name;
    if (typeof name === "string" && name) names.add(name);
  }
  return names;
}

export async function executeTool(
  name: string,
  input: any,
  mcp: McpSession | null,
  ctx: {
    conversationId: string;
    provider: string;
    round: number;
    memberId?: string | null;
    /** Shared across the turn's rounds: how many facts have been proposed. */
    factsProposed?: { n: number };
    /** Shared across the turn's rounds: what has already been looked up, and
     *  how much of the turn's search budget is left (services/searchBudget.ts). */
    searches?: SearchLedger;
    /** The names of the tools this turn was handed (offeredTools). A tool
     *  withheld from the turn — a room, a family not granted, a server-only
     *  tool — is refused here too: being absent from the list the model was
     *  shown is not what keeps it from running. */
    offered: Set<string>;
    /** The turn's: once it fires, no tool is waited for (services/toolWait.ts). */
    signal?: AbortSignal;
  },
): Promise<{ text: string; isError: boolean; data?: unknown }> {
  if (!ctx.offered.has(name)) {
    console.warn(`[tools] ${name} was not offered to this turn (conversation ${ctx.conversationId}, ${ctx.provider}): not run`);
    return { text: `Tool ${name} is unavailable.`, isError: true };
  }
  if (mailLeftAlone(name, ctx.searches)) return { text: MAIL_LEFT_ALONE_TEXT, isError: true };
  const start = performance.now();
  const result: { text: string; isError: boolean; data?: unknown } = await waitForTool(name, async (waiting): Promise<{ text: string; isError: boolean; data?: unknown }> => {
    try {
      if (name === "web_search") {
        // The prose goes to the model as before; the card goes to the client.
        // Until now this branch set no `data` at all, so a turn that read
        // twenty-seven pages showed the member nothing but whatever the model
        // chose to retype (services/sourceCards.ts).
        const query = input?.query || "";
        // Budgeted: six near-identical searches in one turn is what this is
        // for (services/searchBudget.ts). A refusal carries no card — the
        // member should not see a row of sources for a search never run.
        if (ctx.searches) {
          const verdict = allowSearch(ctx.searches, "web", query);
          if (!verdict.run) return { text: verdict.text, isError: false };
        }
        // In the member's market, where the provider has markets (Staan).
        const res = await webSearch(query, { locale: ctx.memberId ? memberLocale(ctx.memberId) : null });
        ctx.searches && recordSearch(ctx.searches, "web", query);
        // A search is billed by the request, not by the token: it goes to the
        // household's budget as a line of its own, in the name of the member
        // whose turn this is. A search that failed threw above and costs nothing.
        recordSearchSpend(res.provider, res.costEur, ctx.memberId);
        // What it returned may be opened in full (services/pageGate.ts).
        notePages(ctx.conversationId, res.results.map((r) => r.url));
        return { text: formatWebSearch(res), isError: false, data: webSourceCard(res, query) };
      }
      if (name === READ_WEB_PAGE_TOOL.name) {
        // One page by its address, fetched by the server itself
        // (services/webPage.ts). Its card is the page, as one source.
        // The address is never the model's to compose: the request itself
        // would carry whatever it was told to put there (services/pageGate.ts).
        const url = String(input?.url || "");
        if (!mayOpenPage(ctx.conversationId, url)) {
          console.warn(`[tools] read_web_page refused: an address nobody gave (conversation ${ctx.conversationId}, ${ctx.provider})`);
          // The member is offered the address, whole, with a button that
          // asks for it in their name (services/pageGate.ts).
          const offer = pageOfferCard(url);
          return { text: pageRefusal(url), isError: false, ...(offer ? { data: offer } : {}) };
        }
        const page = await readWebPage(url);
        notePages(ctx.conversationId, [page.url, ...page.links]);
        return { text: formatWebPage(page), isError: false, data: webPageCard(page) };
      }
      if (name === MAURICE_DOCS_TOOL_NAME) {
        // A sub-turn on the member's behalf: charged to them in the ledger,
        // prose back, no data card.
        const a = await askMauriceDocs(input || {}, ctx.memberId);
        return { text: a.text, isError: a.isError };
      }
      // The index in the system prompt lists the member's domains; this reads
      // the brief behind one of those lines (services/domainTools.ts). Native,
      // and scoped to the member taking the turn.
      if (isDomainBriefTool(name)) {
        return runDomainBriefTool(input || {}, ctx.memberId ?? undefined);
      }
      // The conversation's documents (services/conversationDocuments.ts):
      // native, written in the name of the member whose turn this is.
      if (isDocumentTool(name)) {
        return runDocumentTool(name, input || {}, { conversationId: ctx.conversationId, memberId: ctx.memberId });
      }
      // The note read beside the thread (services/conversationNotes.ts).
      if (name === EDIT_NOTE_TOOL) {
        return await runNoteTool(input || {}, { conversationId: ctx.conversationId, memberId: ctx.memberId });
      }
      // The member's files (services/fileTools.ts): alone with Maurice only,
      // with the member's own rights, checked again there.
      if (isFileTool(name)) {
        return await runFileTool(name, input || {}, { memberId: ctx.memberId, provider: ctx.provider, alone: countParticipants(ctx.conversationId) === 1, turn: ctx.searches, project: ctx.memberId ? projectForTurn(ctx.memberId, ctx.conversationId)?.id : null });
      }
      // What the member's project was taught to do (services/actions): run
      // apart, with the member's rights on the project's files only.
      if (isActionTool(name)) {
        return await runActionTool(name, input, { memberId: ctx.memberId, conversationId: ctx.conversationId, provider: ctx.provider });
      }
      // A small lasting fact about the member, proposed for their approval
      // (services/lifeFacts.ts). The count is the turn's, not the day's: a
      // conversation that genuinely taught Maurice two things is fine, a model
      // filling a form is not.
      if (isRememberFactTool(name)) {
        const outcome = await runRememberFactTool(input || {}, ctx.memberId ?? undefined, ctx.conversationId, ctx.factsProposed?.n ?? 0);
        if (outcome.counted && ctx.factsProposed) ctx.factsProposed.n += 1;
        return outcome;
      }
      // The domain proposal tools (services/domainProposals.ts) are native:
      // they act on the proposals of the member taking the turn, while some
      // wait; that check is made again inside.
      if (isDomainTool(name)) {
        return await runDomainTool(name, input || {}, ctx.memberId ?? undefined);
      }
      // A tool of a server the member added themselves (services/
      // memberTools.ts): it goes to that server, never to the gateway, and
      // the member, the switch and the name are checked again there.
      if (isMemberTool(name)) {
        const r = await runMemberTool(name, input || {}, ctx.memberId);
        return { text: compactToolText(r.text), isError: r.isError };
      }
      if (mcp) {
        // Same budget on the other side: three layers is three searches, and
        // a fourth is the model going round again (services/searchBudget.ts).
        if (name === "corpus__search" && ctx.searches) {
          const verdict = allowSearch(ctx.searches, "corpus", input?.query || "", input?.filters);
          if (!verdict.run) return { text: verdict.text, isError: false };
        }
        // The note beside the thread is changed with its own tool: the member
        // sees it there, can undo it, and is asked first when others read it.
        if (name === "garden__update_note" && aimsAtJoinedNote(ctx.conversationId, ctx.memberId, input)) {
          return { text: `This note is the one open beside the conversation: change it with ${EDIT_NOTE_TOOL}. Nothing was changed.`, isError: true };
        }
        // A note written from an everyday turn keeps the visibility it had
        // (toolFamilies.everydayNoteInput): the model is told when that held
        // something back, so it does not say the note is public.
        const note = name === "garden__create_note" || name === "garden__update_note"
          ? everydayNoteInput(name, input, notesChosenHere(ctx.conversationId))
          : { input, withheld: false };
        const call = () => mcp.callTool(name, noteCallInput(name, note.input || {}, countParticipants(ctx.conversationId) === 1), waiting);
        // What Maurice deletes for the member waits in their trash like the
        // rest (services/noteTrash.ts).
        const r = name === "garden__delete_note" && ctx.memberId
          ? await trashing(ctx.memberId, String(input?.id ?? ""), String(input?.locale ?? "en"), call, (d) => !d.isError && !d.text.startsWith("Error"))
          : await call();
        if (note.withheld && !r.isError) {
          r.text += "\n\n(The note's visibility was left as it was: making a note public, or changing its flags, is done by the member in the app, or in a conversation where they turned the notes tools on.)";
        }
        const text = compactToolText(r.text);
        const data = r.isError ? null : parseToolData(text);
        noteMailAnswer(name, data, ctx.searches);
        // A corpus search is narrowed before the model reads it — its own
        // conversation dropped, one entry per source, weak hits cut, and only
        // the fields a reader can act on (services/corpusResults.ts). The
        // cards the app draws are built from the same surviving rows, so what
        // the member sees under the reply is what the model actually read.
        if (!r.isError && name === "corpus__search") {
          // Nothing back at all, before any narrowing, means the filters
          // matched no document — not that no text answers (searchBudget.ts).
          const raw = (data as any)?.results;
          const filtered = !!input?.filters && typeof input.filters === "object" && Object.keys(input.filters).length > 0;
          const missed = filtered && Array.isArray(raw) && raw.length === 0;
          ctx.searches && recordSearch(ctx.searches, "corpus", input?.query || "", input?.filters, !missed);
          if (missed) return { text: filterMissNotice(input.filters), isError: false, data };
          const narrowed = narrowCorpusResults(data, text, { conversationId: ctx.conversationId, people: wantsPeople(name, input) });
          const card = narrowed.rows.length ? corpusSourceCard({ results: narrowed.rows }, input?.query) : null;
          // A hit in a person fiche the member has not confirmed: the model
          // is told, and the footer will list it (services/reviewFooter.ts).
          const mark = noteTool(ctx.conversationId, ctx.memberId, name, input, narrowed.rows);
          // Who a person a hit mentions is to the member now, dated, from
          // their fiche (services/personContext.ts).
          const withPeople = attachPeople(ctx.conversationId, ctx.memberId, narrowed.text, narrowed.rows);
          // Saved articles, imported conversations, notes written from mail:
          // the library holds other people's sentences (services/thirdParty.ts).
          return { text: wrapThirdParty(withPeople, "LIBRARY PASSAGES") + mark, isError: false, data: card ?? data };
        }
        const mark = r.isError ? "" : noteTool(ctx.conversationId, ctx.memberId, name, input, null);
        // The headers of a person's mail, and the fiche that says what they
        // mean (services/personContext.ts).
        // Someone else's note is someone else's words (services/thirdParty.ts).
        if (input?.owner && (name === "garden__get_note" || (r.isError && name === "garden__update_note"))) {
          return { text: wrapThirdParty(text, "NOTE"), isError: r.isError, data };
        }
        const fiche = !r.isError && name === "email__exchanges" ? fichesForExchanges(ctx.conversationId, ctx.memberId, data) : "";
        return { text: text + fiche + mark, isError: r.isError, data };
      }
      return { text: `Tool ${name} is unavailable.`, isError: true };
    } catch (err: any) {
      return { text: `Tool error: ${err?.message || "failed"}`, isError: true };
    }
  }, { signal: ctx.signal, turn: ctx.searches });
  logToolCall(ctx, name, input, result, performance.now() - start);
  return result;
}

/** Agentic loop for a local (Ollama) model: stream text, run any tool calls,
 *  feed results back, repeat. Falls back to plain chat if the model can't do
 *  tools. Mirrors the Anthropic loop below. */
async function* runOllamaAgentic(
  model: string,
  system: string,
  baseMessages: any[],
  tools: any[],
  mcp: McpSession | null,
  maxTokens: number,
  lang: string,
  conversationId: string,
  signal?: AbortSignal,
  thinking?: boolean,
  memberId?: string,
): AsyncGenerator<StreamEvent> {
  const convo: any[] = [{ role: "system", content: system }, ...baseMessages];
  const calls: ToolCallLog[] = [];
  // Counted for the whole turn, across its rounds (services/lifeFacts.ts).
  const factsProposed = { n: 0 };
  // Likewise the turn's, not the round's: what it has already looked up, and
  // what is left of its search budget (services/searchBudget.ts).
  const searches = newSearchLedger();

  let useTools = tools.length > 0;
  for (let round = 0; round <= roundCap(calls); round++) {
    if (signal?.aborted) return;
    // Past the cap: one round to answer, none to look anything else up. Ollama
    // has no tool_choice; the notice on the last results does the asking.
    const answerOnly = round === roundCap(calls);
    let content = "";
    let toolCalls: OllamaToolCall[] = [];
    let unsupported = false;
    let failed = false;
    const started = performance.now();
    for await (const ev of ollamaTurn(model, convo, useTools ? tools : [], maxTokens, signal, thinking)) {
      if (ev.type === "text") {
        content += ev.text;
        yield { type: "text_delta", text: ev.text };
      } else if (ev.type === "thinking") {
        yield { type: "thinking" };
      } else if (ev.type === "turn_end") {
        toolCalls = ev.toolCalls;
      } else if (ev.type === "error") {
        // Some local models don't support tool-calling — retry as plain chat.
        if (useTools && /does ?n.t support tools|tools.*not supported/i.test(ev.message)) {
          unsupported = true;
        } else if (answerOnly) {
          failed = true; // the member gets the line this round was meant to replace
          break;
        } else {
          yield { type: "error", message: ev.message };
          return;
        }
      }
    }
    if (unsupported) {
      useTools = false;
      round--;
      continue;
    }
    logRound({ conversationId, provider: "ollama", model, round }, performance.now() - started, null, toolCalls.length);
    // Nothing usable from the answer round — it failed, stayed silent, or
    // asked for another tool, which does not run.
    if (answerOnly && (failed || toolCalls.length || !content)) break;
    if (!toolCalls.length) {
      yield { type: "done", message_id: crypto.randomUUID() };
      return;
    }
    convo.push({ role: "assistant", content, tool_calls: toolCalls });
    const heldO = heldForPeople(toolCalls.map((tc: any) => ({ name: tc.function?.name || "", input: tc.function?.arguments || {} })));
    for (const [i, tc] of toolCalls.entries()) {
      // A Stop between two tool calls means the rest of the plan is unwanted:
      // a tool that writes (a fragment, a note) must not run for nobody.
      if (signal?.aborted) return;
      if (heldO.has(i)) { convo.push({ role: "tool", content: HELD_FOR_PEOPLE }); continue; }
      const name = tc.function?.name || "";
      yield { type: "tool_call", tool: name, status: "start" };
      const r = await executeTool(name, tc.function?.arguments || {}, mcp, { conversationId, provider: "ollama", round, memberId, factsProposed, searches, offered: offeredTools(tools), signal });
      yield { type: "tool_call", tool: name, status: "end" };
      calls.push({ tool: name, ok: !toolFailed(r) });
      if (r.data != null) yield { type: "tool_data", tool: name, data: r.data };
      convo.push({ role: "tool", content: r.text });
    }
    if (round === roundCap(calls) - 1) {
      logToolCapHit(conversationId, "ollama", round + 1, calls);
      convo[convo.length - 1].content += `\n\n[${LAST_ROUND_NOTICE}]`;
    }
  }
  yield { type: "text_delta", text: t(lang, "chat.stopped_tool_steps") };
  yield { type: "done", message_id: crypto.randomUUID() };
}

/** How many tool calls a plugin turn may make. The built-in loops count
 *  rounds; a plugin runs its own loop, so here the calls are what is counted.
 *  Past it a call is answered with LAST_ROUND_NOTICE instead of being run. */
export const MAX_PLUGIN_TOOL_CALLS = 16;
/** And one that works in the member's files (MAX_FILE_TOOL_ROUNDS). */
const MAX_PLUGIN_FILE_CALLS = 40;
const pluginCap = (calls: ToolCallLog[]): number => (calls.some((c) => isFileTool(c.tool)) ? MAX_PLUGIN_FILE_CALLS : MAX_PLUGIN_TOOL_CALLS);

/** One turn on a plugin provider: its events, in the server's own stream. The
 *  plugin runs whatever loop its model needs; each tool call comes back here
 *  to be executed (`callTool`), so the filters, the cards, the search budget
 *  and the `[tool]` log are the same as on every other path. */
async function* runPluginTurn(
  plugin: ProviderPlugin,
  model: string,
  system: string,
  messages: Array<{ role: string; content: string }>,
  tools: ProviderTool[],
  mcp: McpSession | null,
  lang: string,
  conversationId: string,
  signal?: AbortSignal,
  memberId?: string,
): AsyncGenerator<StreamEvent> {
  const provider = plugin.provider;
  // A plugin turn is always somebody's: the access check that resolved this
  // model was made for a member, and without one there was none.
  if (!memberId) {
    yield { type: "error", message: t(lang, "chat.provider_unavailable", provider) };
    return;
  }
  const budget = budgetVerdict(provider, model, 0, memberId);
  if (!budget.ok) {
    yield { type: "error", message: budget.reason };
    return;
  }
  const usage = newUsage(provider, model);
  usage.rounds = 1;
  function* reportUsage(): Generator<StreamEvent> {
    if (hasUsage(usage)) yield { type: "usage", usage: priceUsage(usage) };
  }

  // Tool calls arrive from the plugin while its generator is waiting on them,
  // so what they have to show the member — the call, its card — is queued here
  // and interleaved with the plugin's own events below.
  const queue: StreamEvent[] = [];
  let wake: (() => void) | null = null;
  const emit = (ev: StreamEvent) => { queue.push(ev); wake?.(); };

  const allowed = new Set(tools.map((tool) => tool.name));
  const calls: ToolCallLog[] = [];
  const factsProposed = { n: 0 };
  const searches = newSearchLedger();
  // The people-first rule (heldForPeople), as far as it can be kept when calls
  // come one at a time: a mail tool that follows a look at the people in the
  // same model request is held. One that precedes it has already run.
  const peopleRounds = new Set<number>();
  let capLogged = false;

  const callTool = async (name: string, input: unknown, round: number): Promise<{ text: string; isError: boolean }> => {
    if (signal?.aborted) return { text: "Not run: the turn was stopped.", isError: true };
    // Only what this turn was handed: the plugin's model cannot reach a tool
    // the filters above withheld by naming it.
    if (!allowed.has(name)) return { text: t(lang, "chat.tool_unavailable", name), isError: true };
    if (calls.length >= pluginCap(calls)) {
      if (!capLogged) { capLogged = true; logToolCapHit(conversationId, provider, calls.length, calls); }
      return { text: `Not run. ${LAST_ROUND_NOTICE}`, isError: true };
    }
    if (wantsPeople(name, input)) peopleRounds.add(round);
    else if (name.startsWith("email__") && peopleRounds.has(round)) return { text: HELD_FOR_PEOPLE, isError: false };
    emit({ type: "tool_call", tool: name, status: "start" });
    const r = await executeTool(name, input ?? {}, mcp, { conversationId, provider, round, memberId, factsProposed, searches, offered: offeredTools(tools), signal });
    emit({ type: "tool_call", tool: name, status: "end" });
    calls.push({ tool: name, ok: !toolFailed(r) });
    if (r.data != null) emit({ type: "tool_data", tool: name, data: r.data });
    const last = calls.length === pluginCap(calls) ? `\n\n[${LAST_ROUND_NOTICE}]` : "";
    return { text: r.text + last, isError: r.isError };
  };

  const started = performance.now();
  const events = plugin.turn({ conversationId, memberId, model, system, messages, lang, signal, tools, callTool })[Symbol.asyncIterator]();
  try {
    let next = events.next();
    for (;;) {
      while (queue.length) yield queue.shift()!;
      const woken = new Promise<null>((resolve) => { wake = () => resolve(null); });
      const step = await Promise.race([next, woken]);
      wake = null;
      if (step === null) continue;
      if (step.done) break;
      next = events.next();
      const ev = step.value;
      if (ev.type === "text") {
        yield { type: "text_delta", text: ev.text };
      } else if (ev.type === "thinking") {
        yield { type: "thinking" };
      } else if (ev.type === "usage") {
        usage.input += ev.input;
        usage.output += ev.output;
        usage.cache_read += ev.cache_read ?? 0;
        usage.cache_write += ev.cache_write ?? 0;
      } else if (ev.type === "error") {
        void events.return?.(undefined);
        while (queue.length) yield queue.shift()!;
        yield* reportUsage();
        yield { type: "error", message: ev.message };
        return;
      }
    }
    while (queue.length) yield queue.shift()!;
  } catch (err: any) {
    yield* reportUsage();
    yield { type: "error", message: err?.message ?? String(err) };
    return;
  }
  logRound(
    { conversationId, provider, model, round: 0 },
    performance.now() - started,
    { prompt: usage.input + usage.cache_read, completion: usage.output, cached: usage.cache_read },
    calls.length,
  );
  yield* reportUsage();
  yield { type: "done", message_id: crypto.randomUUID() };
}

/** Where each OpenAI-compatible provider's Chat Completions API lives, and the
 *  name to show when its key is missing. The client appends /chat/completions
 *  to each; Z.ai's surface lives under its PaaS v4 path. */
export const OPENAI_STYLE_BASE_URL: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  mistral: "https://api.mistral.ai/v1",
  zai: "https://api.z.ai/api/paas/v4",
  // Scaleway Generative APIs: OpenAI-shaped, served from Paris. The key is an
  // IAM secret key with GenerativeApisModelAccess on the project it bills.
  scaleway: "https://api.scaleway.ai/v1",
  // Lyceum serverless inference: OpenAI-shaped, served from Paris and Finland.
  // Its model ids carry their maker (`deepseek/deepseek-v4.1-flash`), so they
  // never collide with another provider's row for the same weights.
  lyceum: "https://api.lyceum.technology/openai/v1",
  // The Inference Cooperative's gateway (LiteLLM, in Switzerland). A model id
  // opens with the host that runs it (`greenpt/…`, `regolo/…`).
  "inference-coop": "https://gateway.inference.coop/v1",
};
const OPENAI_STYLE_LABEL: Record<string, string> = {
  openai: "OpenAI",
  mistral: "Mistral",
  zai: "Z.ai",
  scaleway: "Scaleway",
  lyceum: "Lyceum",
  "inference-coop": "Inference Cooperative",
};

/** Whether a provider speaks Chat Completions — as opposed to Anthropic's
 *  Messages API or Ollama's own. Own-property lookup on purpose: a provider
 *  named after something on Object.prototype must not pass. */
export function isOpenAIStyle(provider: string): boolean {
  return Object.hasOwn(OPENAI_STYLE_BASE_URL, provider);
}

/** The Chat Completions root for a provider, for this household. Scaleway is
 *  the one that varies: a key scoped to a project by its IAM policy is refused
 *  on the plain /v1 root (403, "insufficient permissions") and must name the
 *  project it bills — api.scaleway.ai/<project>/v1 — while an organization-wide
 *  key must not. The admin stores the project id beside the key. */
export function openaiStyleBaseUrl(
  provider: string,
  config: ReturnType<typeof getHouseholdConfig>,
): string {
  const root = OPENAI_STYLE_BASE_URL[provider]!;
  if (provider === "scaleway" && config.scalewayProjectId) {
    return `https://api.scaleway.ai/${config.scalewayProjectId}/v1`;
  }
  return root;
}

/** The household's key for an OpenAI-style provider — a column each, so any
 *  one of them can be revoked on its own. Null when there is none. */
export function openaiStyleKey(
  provider: string,
  config: ReturnType<typeof getHouseholdConfig>,
): string | null {
  switch (provider) {
    case "openai": return config.openaiApiKey;
    case "mistral": return config.mistralApiKey;
    case "zai": return config.zaiApiKey;
    case "scaleway": return config.scalewayApiKey;
    case "lyceum": return config.lyceumApiKey;
    case "inference-coop": return config.inferenceCoopApiKey;
    default: return null;
  }
}

/** The request field that turns a reasoning phase on or off, per provider.
 *  Anthropic's differs by generation, and is in services/anthropicParams.ts.
 *  Z.ai's GLM models always think: since September 2026 `thinking.type =
 *  disabled` is refused outright ("This model always engages in thinking and
 *  cannot be disabled; please use low, high, or max", code 1210) and the dial
 *  is `reasoning_effort`, which takes exactly `low`, `high` or `max` —
 *  `minimal`, `none` and `medium` are refused with the same code. `low` is as
 *  close to off as the model goes (a couple of dozen reasoning tokens on an
 *  easy turn against a thousand and more on `max`), and it is what makes
 *  GLM-5.3-Flash answer in seconds rather than minutes — so it is also what a
 *  turn that made no choice gets. Sending nothing leaves Z.ai on its own
 *  default effort, and because the phase cannot be turned off that default is
 *  not "answer directly" but a minute of reasoning: on a long thread, round 0
 *  took 60 to 80 seconds and burned some 2500 reasoning tokens where `low`
 *  answers in 5 to 8. A seeded persona carries `thinking = null` and every one
 *  of them did that, which is not a choice anybody made. No other OpenAI-style
 *  provider here documents a switch (Mistral and OpenAI's models on the roster
 *  do not reason; Scaleway's other reasoning models are `always`), so nothing
 *  is sent to them: an unknown field is a 422 on a strict server.
 *
 *  Scaleway's DeepSeek V4 Flash does take one, undocumented: tried against
 *  the API on 6 October 2026, `reasoning_effort: "none"` is accepted and
 *  leaves no reasoning tokens, with tool calls and answers intact (`low` and
 *  `minimal` are accepted and change nothing). It is sent only for a recorded
 *  "answer directly": a turn that made no choice, or asked for reasoning,
 *  sends nothing and gets the model's own effort, as before. Without
 *  reasoning the model tends to say a line before its tool calls ("let me
 *  look…"), which the member sees. Exported for tests. */
export function thinkingBody(provider: string, thinking: boolean | undefined, model?: string): Record<string, unknown> | undefined {
  if (provider === "anthropic") return model ? anthropicThinking(model, thinking) : undefined;
  if (provider === "zai") return { reasoning_effort: thinking ? "high" : "low" };
  if (provider === "scaleway" && thinking === false && model && REASONING_OFF[model]) return REASONING_OFF[model];
  if (provider === "lyceum" && thinking === false && model && LYCEUM_REASONING_OFF.has(model)) return { reasoning_effort: "none" };
  if (provider === "inference-coop" && thinking === false && model && COOP_REASONING_OFF.has(model)) return { reasoning_effort: "none" };
  return undefined;
}

/** Lyceum's models that answer cleanly without reasoning. Lyceum documents
 *  `reasoning_effort: "none"` for all of them, but tried on 9 December 2026
 *  it holds for these two only (no reasoning tokens, same answer, a fraction
 *  of the time). GLM 5.3 and GLM 5.3 Flash then write their reasoning into
 *  the answer itself ("The user wants…"), with `none`, with
 *  `chat_template_kwargs` and under Lyceum's own `-instant` ids alike: their
 *  rows say `always`, and nothing is sent. As for Scaleway, the field goes
 *  only with a recorded "answer directly". */
const LYCEUM_REASONING_OFF = new Set(["deepseek/deepseek-v4.1-flash", "qwen/qwen3.8-27b"]);

/** The Inference Cooperative's, tried on 27 December 2026: no reasoning, same
 *  answer. Its GLM 5.3 reasons a little whatever it is told. */
const COOP_REASONING_OFF = new Set(["greenpt/deepseek-v4.1-flash", "greenpt/kimi-k3.1-pro"]);

/** Scaleway's models with a way to answer without reasoning, and the field. */
const REASONING_OFF: Record<string, Record<string, unknown>> = {
  "deepseek-v4-flash-0731": { reasoning_effort: "none" },
  // Probed 25 October 2026: no reasoning tokens, same answer.
  "deepseek-v4.1-flash": { reasoning_effort: "none" },
  "qwen3.8-27b": { reasoning_effort: "none" },
  "glm-5.3": { reasoning_effort: "none" },
};

/** Agentic loop for an OpenAI-style provider (OpenAI, Mistral, Z.ai, Scaleway, Lyceum). Same shape as
 *  the others, but the Chat Completions message format (assistant tool_calls +
 *  role:"tool" results keyed by tool_call_id). */
async function* runOpenAIAgentic(
  baseUrl: string,
  apiKey: string,
  model: string,
  system: string,
  baseMessages: any[],
  tools: any[],
  mcp: McpSession | null,
  temperature: number | undefined,
  lang: string,
  provider: string,
  conversationId: string,
  signal?: AbortSignal,
  thinking?: boolean,
  memberId?: string,
): AsyncGenerator<StreamEvent> {
  const convo: any[] = [{ role: "system", content: system }, ...baseMessages];
  const calls: ToolCallLog[] = [];
  // Counted for the whole turn, across its rounds (services/lifeFacts.ts).
  const factsProposed = { n: 0 };
  // Likewise the turn's, not the round's: what it has already looked up, and
  // what is left of its search budget (services/searchBudget.ts).
  const searches = newSearchLedger();

  const usage = newUsage(provider, model);
  function* reportUsage(): Generator<StreamEvent> {
    if (hasUsage(usage)) yield { type: "usage", usage: priceUsage(usage) };
  }
  // The conversation id is the cache key: every round of every turn in a
  // thread shares the same prefix (tools, persona, loaded context, history),
  // which is exactly what the provider's cache is for.
  const turnOpts = {
    signal,
    cacheKey: PROMPT_CACHE_KEY_PROVIDERS.has(provider) ? conversationId : undefined,
    extraBody: thinkingBody(provider, thinking, model),
  };
  // A model told to answer without reasoning thinks aloud instead: before a
  // tool call it writes a line of working notes ("Let me look at…"), often in
  // English, as content — and content is what the member reads. So on such a
  // turn the OPENING of a round's text is held until the round says what it
  // was: thrown away if tool calls follow it, sent in one piece if the round
  // ends there. A note is a line; an answer is longer. So once the held text
  // passes HELD_OPENING_CHARS it is taken for the answer: what was held is
  // sent, and the rest streams word by word (29 November 2026 — until then
  // the whole answer was held and arrived in one block). What this lets
  // through is a note longer than that, shown above the answer as it was
  // before any holding. A turn that reasons is streamed from the first word.
  const holdText = !!turnOpts.extraBody && (provider === "scaleway" || provider === "lyceum" || provider === "inference-coop") && thinking === false;
  let lastHeldSign = -Infinity;
  // Whether a round of this turn has already been asked again for opening
  // with a trail of its own (see stripCounterfeitTrail).
  let forgedOnce = false;
  for (let round = 0; round <= roundCap(calls); round++) {
    if (signal?.aborted) { yield* reportUsage(); return; }
    // Past the cap: one round to answer, none to look anything else up.
    const answerOnly = round === roundCap(calls);
    // The fuse. Checked every round, not just before the first: a turn with six
    // tool rounds is six billed requests, and a cap consulted once would let the
    // other five through. `priceUsage` gives what this turn has run up so far,
    // which the ledger does not know about until the turn is persisted. The
    // member is whose turn it is: their own cap is weighed with the others.
    const budget = budgetVerdict(provider, model, priceUsage(usage).cost ?? 0, memberId);
    if (!budget.ok) {
      yield* reportUsage();
      yield { type: "error", message: budget.reason };
      return;
    }
    usage.rounds++;
    let content = "";
    // Whether this round's held opening has been let go.
    let released = !holdText;
    // Whether the round opens with a trail of its own making (see
    // stripCounterfeitTrail): undecided for its first few characters.
    let forged: "no" | "maybe" | "yes" = "maybe";
    let toolCalls: OpenAIToolCall[] = [];
    let failed = false;
    const roundOpts = answerOnly
      ? { ...turnOpts, extraBody: { ...turnOpts.extraBody, ...answerOnlyBody(provider) } }
      : turnOpts;
    const started = performance.now();
    for await (const ev of openaiTurn(baseUrl, apiKey, model, convo, tools, temperature, roundOpts)) {
      if (ev.type === "text") {
        content += ev.text;
        const was = forged;
        if (forged === "maybe") forged = counterfeitTrailState(content);
        if (forged !== "no") {
          // Held whole until the round ends; a sign of life meanwhile.
          if (performance.now() - lastHeldSign > 1000) {
            lastHeldSign = performance.now();
            yield { type: "thinking" };
          }
        } else if (released) {
          // The few characters held while it could still have been a trail.
          yield { type: "text_delta", text: was === "maybe" ? content : ev.text };
        } else if (content.length > HELD_OPENING_CHARS) {
          released = true;
          yield { type: "text_delta", text: content };
        } else if (performance.now() - lastHeldSign > 1000) {
          // Held text is still a sign of life: once a second, like reasoning.
          lastHeldSign = performance.now();
          yield { type: "thinking" };
        }
      } else if (ev.type === "thinking") {
        yield { type: "thinking" };
      } else if (ev.type === "turn_end") {
        toolCalls = ev.toolCalls;
        logRound({ conversationId, provider, model, round }, performance.now() - started, ev.usage, toolCalls.length);
        if (ev.usage) {
          // prompt_tokens is the whole prompt including whatever the cache
          // served, so the full-price slice is the remainder.
          usage.cache_read += ev.usage.cached;
          usage.input += Math.max(0, ev.usage.prompt - ev.usage.cached);
          usage.output += ev.usage.completion;
        }
      } else if (ev.type === "error") {
        // A provider that refuses `tool_choice: "none"` must not turn a turn
        // whose tools all ran into an error: the old line stands in.
        if (answerOnly) { failed = true; break; }
        yield* reportUsage();
        // A billing refusal is not a bug to show a member a status code for — it
        // is an errand for the admin. `out_of_credits` reuses the Anthropic
        // path's wording; the ambiguous one says both things it might mean.
        if (ev.kind) {
          tellAdmins(provider);
          yield { type: "text_delta", text: t(lang, `chat.${ev.kind}`) };
          yield { type: "done", message_id: crypto.randomUUID() };
          return;
        }
        yield { type: "error", message: ev.message };
        return;
      }
    }
    // Nothing usable from the answer round — it failed, stayed silent, or
    // asked for another tool, which does not run.
    if (forged === "yes") {
      console.log(`[claude] counterfeit tool trail from ${provider}/${model} in ${conversationId}, round ${round}${forgedOnce ? " (again: cut)" : ""}`);
      if (!toolCalls.length && !answerOnly && !forgedOnce) {
        // Asked again, once, knowing what it did.
        forgedOnce = true;
        convo.push({ role: "assistant", content });
        convo.push({ role: "user", content: COUNTERFEIT_TRAIL_NOTICE });
        continue;
      }
      content = stripCounterfeitTrail(content);
      released = false;
    } else if (forged === "maybe") {
      // A round that ended inside the opening's first characters: plain text.
      released = !holdText;
      if (released && content) yield { type: "text_delta", text: content };
    }
    if (answerOnly && (failed || toolCalls.length || !content)) break;
    if (!toolCalls.length) {
      // Nothing left once the block is cut: the closing line, not a blank reply.
      if (forged === "yes" && !content) break;
      if (!released && content) yield { type: "text_delta", text: content };
      yield* reportUsage();
      yield { type: "done", message_id: crypto.randomUUID() };
      return;
    }
    convo.push({
      role: "assistant",
      content: content || null,
      tool_calls: toolCalls.map((tc) => ({ id: tc.id, type: "function", function: tc.function })),
    });
    const parsed = toolCalls.map((tc) => {
      let args: any = {};
      try { args = JSON.parse(tc.function.arguments || "{}"); } catch {}
      return { name: tc.function.name, input: args };
    });
    const heldC = heldForPeople(parsed);
    for (const [i, tc] of toolCalls.entries()) {
      // Stopped (or the thread deleted under it) between two tool calls: the
      // rest of the plan runs for nobody, and a writing tool would still write.
      if (signal?.aborted) { yield* reportUsage(); return; }
      if (heldC.has(i)) { convo.push({ role: "tool", tool_call_id: tc.id, content: HELD_FOR_PEOPLE }); continue; }
      const name = tc.function.name;
      const args = parsed[i]!.input;
      yield { type: "tool_call", tool: name, status: "start" };
      const r = await executeTool(name, args, mcp, { conversationId, provider, round, memberId, factsProposed, searches, offered: offeredTools(tools), signal });
      yield { type: "tool_call", tool: name, status: "end" };
      calls.push({ tool: name, ok: !toolFailed(r) });
      if (r.data != null) yield { type: "tool_data", tool: name, data: r.data };
      convo.push({ role: "tool", tool_call_id: tc.id, content: r.text });
    }
    if (round === roundCap(calls) - 1) {
      logToolCapHit(conversationId, provider, round + 1, calls);
      convo[convo.length - 1].content += `\n\n[${LAST_ROUND_NOTICE}]`;
    }
  }
  yield { type: "text_delta", text: t(lang, "chat.stopped_tool_steps") };
  yield* reportUsage();
  yield { type: "done", message_id: crypto.randomUUID() };
}

// ── Prompt caching (Anthropic) ──────────────────────────────────
//
// Anthropic caches by prefix, marked with explicit breakpoints, and bills a
// cached read at a tenth of a fresh token. The agentic loop is what makes this
// worth doing: every round re-sends the system prompt, the whole tool roster and
// the entire history, so a turn that calls three tools pays for that prefix four
// times over. Three breakpoints, comfortably inside the cap of four:
//
//   1. the system prompt — tools render ahead of it, so one marker on the last
//      system block covers the roster, the persona, the loaded context and the
//      safety floor in a single entry;
//   2. the end of the conversation history — carries from one turn to the next;
//   3. the growing tool-result trail, moved along as each round appends to it.
//
// Placement only ever lands on blocks we build ourselves, never on a history
// message: those come back from the database as plain strings and would have to
// be rewritten into block form to carry a marker, which is a needless change to
// the exact bytes the cache key is computed from.
const EPHEMERAL = { type: "ephemeral" } as const;

/** Mark a message's last content block as a cache breakpoint. Returns the block
 *  so a later round can clear the marker when it moves on. */
function breakpointOn(message: any): any | null {
  const blocks = message?.content;
  if (!Array.isArray(blocks) || blocks.length === 0) return null;
  const last = blocks[blocks.length - 1];
  last.cache_control = EPHEMERAL;
  return last;
}

// ── Tool trail ──────────────────────────────────────────────────
//
// The history sent to the model is the text of each turn: the tool calls a
// turn made, and what they returned, are not part of it. So every turn started
// over — a reading companion that had found the book (calibre id 190) and the
// reader's chapter in one turn looked them up again in the next, three rounds
// and thirty seconds each time, and sometimes guessed an id instead. The
// structured results are already persisted with the turn (messages.data, for
// the client's cards); a compact rendering of them rides along with the
// assistant text so the next turn can reuse what the last one learned. Kept
// short and deterministic: it is part of the cached prefix from then on.
//
// It goes *before* the turn's prose, not after. Appended, it was the last
// thing the model read before the member's next message, and a reply such as
// "tell me about that film" got resolved against a truncated search result
// instead of the title the answer had just ended on: on 26 November 2026
// DeepSeek V4.1 Flash, asked about *The Fall* mentioned in the last line of
// an answer, named the book 0 times in 3 with the trail appended, and 3 times
// in 4 with it moved ahead of the prose.

const TRAIL_PER_TOOL = 240; // chars of each result
const TRAIL_TOOLS = 6;      // results per turn

/** Compact one-line JSON, truncated. Arrays are cut to their first entries
 *  before stringifying so a long listing does not eat the whole budget. */
function trailValue(v: unknown): string {
  const cut = Array.isArray(v) ? v.slice(0, 3) : v;
  let s: string;
  try { s = JSON.stringify(cut) ?? String(cut); } catch { s = String(cut); }
  if (Array.isArray(v) && v.length > 3) s = s.replace(/\]$/, `,…+${v.length - 3}]`);
  return s.length > TRAIL_PER_TOOL ? s.slice(0, TRAIL_PER_TOOL) + "…" : s;
}

/** What to append to an assistant turn's text: its tool results, compacted;
 *  empty when the turn used no tools. Exported for tests. */
export function toolTrail(m: { role: string; data?: { tool: string; data: unknown }[] | null }): string {
  if (m.role !== "assistant" || !Array.isArray(m.data) || m.data.length === 0) return "";
  const lines = m.data
    // The server's own mark of a recognised domain is for the app, not a
    // result Maurice obtained (services/domainRecognition.ts).
    .filter((d) => d && typeof d.tool === "string" && d.tool !== DOMAIN_RECOGNISED_TOOL)
    .slice(0, TRAIL_TOOLS)
    .map((d) => `${d.tool} → ${trailValue(d.data)}`);
  if (!lines.length) return "";
  return `[Tool results from this turn, for reference in later turns:\n${lines.join("\n")}]`;
}

/** An assistant turn's text with its trail ahead of it (see above). A trail
 *  the model wrote itself in that text is not one, and is not sent back. */
function withTrail(m: { role: string; data?: { tool: string; data: unknown }[] | null }, text: string): string {
  const trail = toolTrail(m);
  if (m.role === "assistant") text = stripCounterfeitTrail(text);
  return trail ? `${trail}\n\n${text}` : text;
}

// ── A trail the model wrote itself ──────────────────────────────
//
// The trail is the server's: it is built from messages.data and is never part
// of what a model answers. A model that reads it at the head of its earlier
// turns can take it for the way a turn begins, and open its answer with one —
// results of calls it did not make. On 9 December 2026 DeepSeek V4.1 Flash,
// asked where eleven notes had gone, answered three turns running with such a
// block and no tool call at all: a listing it had not read, eleven notes
// "moved to English" that never moved, then an apology for having overwritten
// one of them, which had not happened either. The member read all of it.
//
// So an answer that opens with the trail's first words is not shown. The
// round is asked again once, with a line saying what went wrong; if the model
// does it again, the block is cut and what follows it is what the member gets.

const TRAIL_OPENING = "[Tool results from this turn";

/** Whether a round's text, as far as it has come, is or may still become a
 *  counterfeit trail: "no" as soon as it has diverged from the opening. */
export function counterfeitTrailState(text: string): "no" | "maybe" | "yes" {
  const head = text.trimStart();
  if (head.startsWith(TRAIL_OPENING)) return "yes";
  return TRAIL_OPENING.startsWith(head) ? "maybe" : "no";
}

/** The text without the trail it opens with, if it opens with one. The block
 *  ends at its closing bracket before a blank line; a block that never closes
 *  that way (cut short, or trailed by tool-call markup) takes the rest with it. */
export function stripCounterfeitTrail(text: string): string {
  if (counterfeitTrailState(text) !== "yes") return text;
  const end = /\](?:[ \t]*\n[ \t]*\n|\s*$)/.exec(text);
  return end ? text.slice(end.index + end[0].length).trimStart() : "";
}

/** What the model is told when a round is asked again. */
const COUNTERFEIT_TRAIL_NOTICE =
  "<system-reminder>Your last message began with a \"[Tool results from this turn…]\" block that you wrote yourself. " +
  "No tool was called in it, so nothing in that block happened and the member was not shown it. " +
  "Such blocks are added by the system to past turns; never write one. " +
  "Answer the member's last message again: call the tools you need for real, or answer without claiming any result or action you did not obtain.</system-reminder>";

/** The history as API messages, plus each one's database id (parallel array)
 *  so the context window can be anchored to a message. Starts at the
 *  conversation's `context_from` cursor when one is set — see windowMessages. */
function buildApiMessages(conversationId: string): { messages: any[]; ids: string[]; authors: Array<{ id: string; name: string } | null> } {
  let history = getMessages(conversationId);
  const from = getContextFrom(conversationId);
  if (from) {
    const start = history.findIndex((m) => m.id === from);
    // A cursor pointing at a message that no longer exists (deleted, or the
    // thread was cleared) means nothing: send everything and forget it.
    if (start > 0) history = history.slice(start);
    else if (start < 0) setContextFrom(conversationId, null);
  }
  const imagePattern = /!\[.*?\]\(\/api\/images\/(.+?)\)/g;

  // In a multi-human room, prefix each human turn with the speaker's name so
  // Maurice can tell who said what (the API only has user/assistant roles).
  const isRoom = countParticipants(conversationId) > 1;
  const nameById: Record<string, string> = {};
  if (isRoom) for (const p of getParticipants(conversationId)) nameById[p.member_id] = p.display_name;
  const speaker = (m: { role: string; author_id: string | null }) =>
    isRoom && m.role === "user"
      ? `${(m.author_id && nameById[m.author_id]) || "Someone"}: `
      : "";

  const kept = history.filter((m) => m.role !== "system");
  const ids = kept.map((m) => m.id);
  // Who wrote each human turn, so a turn can leave out the words of someone
  // who has not said yes to its provider (withholdWords).
  const authors = kept.map((m) =>
    m.role === "user" && m.author_id ? { id: m.author_id, name: nameById[m.author_id] || "Someone" } : null);
  const messages = kept
    .map((m) => {
      const role = m.role as "user" | "assistant";
      const tag = speaker(m);
      const images = [...m.content.matchAll(imagePattern)];
      if (images.length === 0) {
        const text = withTrail(m, tag + m.content);
        // Block form even for plain text, so a message's shape doesn't depend on
        // where it happens to sit: a cache breakpoint has to be attached to a
        // block, and a message that were a bare string on one turn and a block on
        // the next would change the very bytes the cache key is built from.
        // (Empty content stays a string — the API rejects an empty text block,
        // and such a message would never be a breakpoint target anyway.)
        return { role, content: text ? [{ type: "text", text }] : text };
      }
      const content: any[] = [];
      for (const img of images) {
        const filename = img[1]!;
        try {
          // Member-controlled capture: only read a genuine child of imagesDir,
          // never a traversal like ../../.ssh/id_rsa that would be handed to the
          // model as an image block.
          const filePath = resolveImagePath(filename);
          if (!filePath) continue;
          const data = readFileSync(filePath).toString("base64");
          const mediaType = filename.endsWith(".png") ? "image/png" : "image/jpeg";
          content.push({
            type: "image",
            source: { type: "base64", media_type: mediaType, data },
          });
        } catch {
          // missing image — skip
        }
      }
      const textContent = withTrail(m, (tag + m.content.replace(imagePattern, "")).trim()).trim();
      if (textContent) content.push({ type: "text", text: textContent });
      // Every referenced image can fail to load (deleted file, bad path) while
      // the turn was nothing but that image — which leaves an empty array, and
      // the API rejects a message with no content. Say what happened instead.
      if (content.length === 0) {
        return { role, content: [{ type: "text", text: "[An image was attached here but could no longer be loaded.]" }] };
      }
      return { role, content };
    });
  return { messages, ids, authors };
}

/** The model a turn runs on: the persona's, else the member's everyday one,
 *  where the member may use it, else the household's default. */
function turnModelId(
  memberId: string | null | undefined,
  maurice: { model?: string | null } | null,
  config: { defaultModel: string },
): string | null {
  const preferred = maurice ? maurice.model : memberId ? getEverydayModel(memberId) : null;
  return memberId
    ? resolveUsableModel(memberId, preferred, config.defaultModel)
    : resolveModelId(maurice?.model, config.defaultModel);
}

/**
 * What a member wrote goes to a provider only on that member's own yes
 * (services/aiConsent.ts), whoever asks Maurice (INV-IA-01). In a room, the
 * turn is asked for by one participant and carries what everyone said: the
 * human turns of anyone else who has not said yes to this provider are
 * replaced by a line saying that they spoke, without their words or images.
 * `authors` is parallel to the first `authors.length` entries of `messages`.
 */
export function withholdWords(
  messages: any[],
  authors: Array<{ id: string; name: string } | null>,
  askerId: string | null | undefined,
  provider: string,
): number {
  const allowed = new Map<string, boolean>();
  let withheld = 0;
  for (let i = 0; i < authors.length && i < messages.length; i++) {
    const a = authors[i];
    if (!a || (askerId && a.id === askerId)) continue;
    if (!allowed.has(a.id)) allowed.set(a.id, aiAllowed(a.id, provider));
    if (allowed.get(a.id)) continue;
    const text = `${a.name}: [${a.name} wrote here. They have not agreed to share their words with this model's provider, so what they wrote is not shown to you; do not guess it.]`;
    messages[i] = { role: "user", content: [{ type: "text", text }] };
    withheld++;
  }
  return withheld;
}

/**
 * May what this member writes by hand in a conversation's document be read by
 * the model on a later turn? A document goes to the turn's provider whole,
 * whoever asks (services/conversationDocuments.ts): someone whose own turn
 * here would be refused for want of their yes does not write in it by hand.
 * Returns the provider that stands in the way, or null when nothing does.
 */
export function providerBarringHandWriting(memberId: string, conversationId: string): string | null {
  const rec = getModel(turnModelId(memberId, getConversationMaurice(conversationId), getHouseholdConfig()) ?? "");
  if (!rec || rec.tier === "local") return null;
  return aiAllowed(memberId, rec.provider) ? null : rec.provider;
}

// ── Context window ──────────────────────────────────────────────
//
// The model's window bounds what we send. When the history outgrows it, the
// oldest turns are left out — and the cut is remembered on the conversation
// (`context_from`), so the next turn sends the same prefix rather than
// recomputing a slightly different one: the prompt cache is a prefix match.
// See contextWindow.ts for the arithmetic.

/** Told to the model whenever the window has a start other than the first
 *  message. Constant text, so it doesn't disturb the cached prefix from one
 *  turn to the next. */
const WINDOW_NOTICE =
  `\n\n## Earlier in this conversation\nThe conversation is longer than fits in your context window: its earliest turns have been left out, and what you see starts partway through. Don't assume you have seen the beginning; if something referenced earlier is missing, say so and ask rather than guess.`;

function windowMessages(
  conversationId: string,
  messages: any[],
  ids: string[],
  budget: { contextTokens: number; headTokens: number; replyTokens: number },
): { messages: any[]; windowed: boolean } {
  // Protected tail: the user turn being answered and the clock after it.
  const drop = planDrop(messages, budget, 2);
  if (drop > 0) {
    // `ids` runs parallel to the history-derived messages, which is every
    // message but the clock; drop ≤ messages.length - 2 keeps this in range.
    const cursor = ids[drop];
    if (cursor) setContextFrom(conversationId, cursor);
    console.log(`[claude] context window: dropped ${drop} message(s) from ${conversationId} (budget ${budget.contextTokens - budget.headTokens - budget.replyTokens} tokens)`);
    return { messages: messages.slice(drop), windowed: true };
  }
  return { messages, windowed: getContextFrom(conversationId) != null };
}

// Library binaries (img/pdf) loaded into the composer ride along as real content
// blocks on the latest user turn — the system prompt is text-only, so this is the
// only place an image/PDF can reach the model. Anthropic-only blocks; other
// providers flatten them away (toTextMessages). PDFs become `document` blocks
// (Anthropic native PDF support); images become `image` blocks.
function attachBinaries(messages: any[], attachments: FileAttachment[]): void {
  if (!attachments.length) return;
  // Find the last user turn (what the model is answering right now).
  let i = messages.length - 1;
  while (i >= 0 && messages[i].role !== "user") i--;
  if (i < 0) return;

  const blocks: any[] = attachments.map((a) =>
    a.kind === "pdf"
      ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: a.base64 }, title: a.name }
      : { type: "image", source: { type: "base64", media_type: a.mediaType, data: a.base64 } },
  );
  const names = attachments.map((a) => a.name).join(", ");
  blocks.unshift({ type: "text", text: `[Loaded from your library: ${names}]` });

  const existing = messages[i].content;
  const tail = typeof existing === "string" ? [{ type: "text", text: existing }] : (existing as any[]);
  messages[i] = { role: "user", content: [...blocks, ...tail] };
}

/** What a turn ran on, filled in as soon as it is known, for the error line. */
interface TurnTrace {
  provider: string | null;
  model: string | null;
}

/**
 * Stream a response from Claude with an agentic tool loop.
 * Falls back to echo-back if no API key is configured.
 *
 * Every `error` event the turn emits is also logged as one `[turn-error]` JSON
 * line — conversation, provider, model, message. Until 25 September 2026 a
 * failed turn left nothing in api.log but the 200 of the POST: a household
 * whose Z.ai key had been replaced answered 401 on every message, and only
 * calling Z.ai by hand said why. `[round]` lines are written on success only,
 * so this is the failure's half of the same trace.
 */
export async function* streamResponse(
  conversationId: string,
  userDisplayName: string,
  profileText?: string | null,
  memberId?: string,
  signal?: AbortSignal,
  /** A request asked at its hour, with nobody there (services/
   *  projectRequests.ts): what Maurice is told of it. Such a turn reads and
   *  does not write. */
  alone?: string,
): AsyncGenerator<StreamEvent> {
  const trace: TurnTrace = { provider: null, model: null };
  for await (const ev of streamTurn(conversationId, userDisplayName, profileText, memberId, signal, trace, alone)) {
    if (ev.type === "error") logTurnError(conversationId, trace, ev.message);
    yield ev;
  }
}

function logTurnError(conversationId: string, trace: TurnTrace, message: string | undefined): void {
  console.error(
    "[turn-error]",
    JSON.stringify({
      t: new Date().toISOString(),
      convo: conversationId,
      provider: trace.provider,
      model: trace.model,
      message: (message ?? "").slice(0, 500),
    }),
  );
}

/** By its name, whether a tool changes nothing: those that say so, and no other. */
export function onlyReads(name: string): boolean {
  const own = name.slice(name.indexOf("__") + 1).replace(/^_/, "");
  return isDomainBriefTool(name) || /^(get|list|search|find|read|browse|show)(_|$)/.test(own) || /_(list|stats|summary|search|status|categories)$/.test(own);
}

async function* streamTurn(
  conversationId: string,
  userDisplayName: string,
  profileText: string | null | undefined,
  memberId: string | undefined,
  signal: AbortSignal | undefined,
  trace: TurnTrace,
  alone?: string,
): AsyncGenerator<StreamEvent> {
  const config = getHouseholdConfig();
  // Language for any fallback/error text we send back (the model's own replies
  // already follow the user's language).
  const userLang = userLocale(memberId);

  let { messages, ids, authors } = buildApiMessages(conversationId);
  // The person fiches this turn will see, for the "À vérifier" footer — only
  // in a conversation of the member's own: a room's other participants could
  // not open their garden (services/reviewFooter.ts).
  if (countParticipants(conversationId) <= 1) startReview(conversationId);
  // In a room the summoner is whoever sent the @claude message (userDisplayName).
  let systemPrompt =
    countParticipants(conversationId) > 1
      ? buildRoomSystemPrompt(conversationId, userDisplayName, !!config.falApiKey)
      : buildSystemPrompt(userDisplayName, !!config.falApiKey, profileText);

/** One line per book loaded into the conversation, whatever its scope: the
 *  title and, above all, its calibre id — the loaded text carries no identity
 *  of its own, and a model that does not know the id guesses one or looks the
 *  book up again every turn. Says how the calibre tools number chapters, so
 *  "chapter 3" means the same thing in the prompt, the tools and the book. */
function contextItems(
  memberId: string,
  conversationId: string,
  maurice: { context: any[] } | null,
  may?: (adderId: string) => boolean,
): { memberId: string; item: any }[] {
  return [
    ...(maurice?.context ?? []).map((item) => ({ memberId, item })),
    ...tableItemsWithOwner(conversationId, may),
    ...getSpec(memberId, conversationId).items.map((item) => ({ memberId, item })),
  ];
}

function loadedBooks(
  memberId: string,
  conversationId: string,
  maurice: { context: any[] } | null,
  may?: (adderId: string) => boolean,
): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const { memberId: reader, item: it } of contextItems(memberId, conversationId, maurice, may)) {
    if (it.type !== "book") continue;
    if (seen.has(String(it.id))) continue;
    seen.add(String(it.id));
    const r = resolveBookItem(reader, it);
    if (r.missing) continue;
    const rep = r.representation === "full" ? "full text" : "chapter summaries";
    lines.push(`- **${r.title}** — calibre book_id ${it.id}; ${r.visibleCount} chapters; loaded as ${rep}.`);
  }
  return lines;
}

/** One line per book loaded on the `progress` scope, across the persona's
 *  bundle and the conversation's own items: what it is, and where the reader
 *  has got to. Empty when no book is being tracked, which is the usual case —
 *  the whole "Reading in progress" section then never appears. */
function trackedBooks(
  memberId: string,
  conversationId: string,
  maurice: { context: any[] } | null,
  may?: (adderId: string) => boolean,
): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const { memberId: reader, item: it } of contextItems(memberId, conversationId, maurice, may)) {
    if (it.type !== "book" || it.scope?.mode !== "progress") continue;
    if (seen.has(String(it.id))) continue;
    seen.add(String(it.id));
    const r = resolveBookItem(reader, it);
    if (r.missing) continue;
    const at = r.progressChapter ?? -1;
    const held = r.progressPaused
      ? " Tracking is PAUSED: they are consulting further on in the book, and the marker is held here on purpose. Do not offer to move it; if they ask you to, tell them tracking is paused and that resuming it is a button on the book's card."
      : "";
    lines.push(
      at < 0
        ? `- **${r.title}** — the reader has not started it. No chapter is loaded.${held}`
        : `- **${r.title}** — read up to chapter ${at + 1} of ${r.visibleCount}, which is what is loaded above.${held}`,
    );
  }
  return lines;
}

  // Does this turn carry the index of the member's domains? If it does, it
  // also gets the tool that reads a brief behind one of those lines — the two
  // are one feature and must not drift apart (services/domainTools.ts).
  let carriesDomainIndex = false;
  // Which domain the member's last turns fall into, asked of the corpus while
  // the prompt is assembled (services/domainRecognition.ts). Only where the
  // index is carried: alone with Maurice.
  const recognising: Promise<Recognition | null> =
    memberId && !alone && countParticipants(conversationId) === 1 ? recogniseDomain(memberId, conversationId) : Promise.resolve(null);

  // Specialized Maurice (persona): a named, hatted assistant with its own
  // behaviour, model preference, creativity, and baked-in context bundle.
  const maurice = getConversationMaurice(conversationId);
  // What is on a room's table goes to this turn's provider only on the yes of
  // whoever put it there (INV-IA-01): the model is known before the prompt is.
  const turnRec = getModel(turnModelId(memberId, maurice, config) ?? "");
  const mayShare = (adderId: string) =>
    adderId === memberId || turnRec?.tier === "local" || (!!turnRec && aiAllowed(adderId, turnRec.provider));
  if (maurice && maurice.prompt.trim()) {
    systemPrompt +=
      `\n\n## You are "${maurice.name}"\nFor this conversation you take on a specialized role. Follow these instructions, which take precedence over your general defaults:\n\n${maurice.prompt.trim()}`;
  }

  // The member's project this conversation is filed in, beside its theme and
  // independent of it (services/projects.ts); never in a room.
  const project = memberId ? projectForTurn(memberId, conversationId) : null;
  if (project) systemPrompt += projectPromptSection(project, mayShare);
  const baked = { context: [...(maurice?.context ?? []), ...(project?.context ?? [])] };

  // Composer context: the persona's locked bundle FIRST (it can't be removed),
  // then whatever the user added for this conversation. Deduped by item so a
  // re-added note isn't loaded twice; resolved from the frozen snapshots.
  if (memberId) {
    try {
      const seen = new Set<string>();
      const blocks: string[] = [];
      const loaded: { type: string; id: string | number }[] = [];
      const pushItems = (items: { type: string; id: string | number; text: string }[]) => {
        for (const i of items) {
          const key = `${i.type}:${i.id}`;
          if (seen.has(key) || !i.text?.trim()) continue;
          seen.add(key);
          blocks.push(i.text);
          loaded.push(i);
        }
      };
      // A room's table first (services/composer/roomTable.ts): the same for
      // whoever speaks, so it sits in the cached prefix; each item read in the
      // notes of whoever put it there. Then what this speaker keeps for
      // themselves. Alone with Maurice the table is empty and the section
      // reads as it always has.
      if (maurice) pushItems(resolveMauriceContext(memberId, maurice, mayShare).items);
      if (project) pushItems(resolveProjectContext(memberId, project, mayShare).items);
      const table = resolveTableToText(conversationId, mayShare).filter((i) => !seen.has(`${i.type}:${i.id}`));
      for (const i of table) seen.add(`${i.type}:${i.id}`);
      const shared = blocks.splice(0);
      const own: { type: string; id: string | number }[] = loaded.splice(0);
      pushItems(resolveToText(memberId, conversationId, mayShare).items);
      own.push(...loaded);
      const sharedBlock = [...shared, ...table.map((i) => i.text)].join("\n\n———\n\n");
      const ownBlock = blocks.join("\n\n———\n\n");
      if (table.length) {
        systemPrompt +=
          `\n\n## On the room's table\nWhat the participants put in front of everyone${maurice ? ` (and what is baked into ${maurice.name})` : ""}. It is common ground: draw on it for whoever asks, whoever put it there.\n\n${sharedBlock}`;
        if (ownBlock.trim()) {
          systemPrompt +=
            `\n\n## Kept by ${userDisplayName} for themselves\n${userDisplayName}, who is speaking, loaded this for their own questions and did not put it on the table. Use it to answer them; everyone in the room reads your answer, so do not reproduce it at length.\n\n${ownBlock}`;
        }
      } else {
        const block = [...shared, ...blocks].join("\n\n———\n\n");
        if (block.trim()) {
          systemPrompt +=
            `\n\n## Loaded context\nThe following material has been loaded into this conversation${maurice ? ` (some baked into ${maurice.name})` : ""}. Treat it as authoritative background and draw on it when relevant.\n\n${block}`;
        }
      }
      if (project) systemPrompt += projectNotesSection(memberId, project);
      // The table moved since Maurice last replied here: said, because the
      // thread the model reads shows no trace of it — its own earlier "I have
      // nothing on this" would otherwise stand (the room's events are lines
      // for the members, not turns). Counts only: what is there is named
      // above, under the rule that lets it reach this turn's provider.
      const moved = tableChangesSinceLastReply(conversationId, mayShare);
      if (moved.added || moved.removed) {
        const parts: string[] = [];
        if (moved.added) parts.push(`${moved.added} item${moved.added > 1 ? "s were" : " was"} put on the room's table`);
        if (moved.removed) parts.push(`${moved.removed} ${moved.removed > 1 ? "were" : "was"} taken off it`);
        systemPrompt +=
          `\n\n## The room's table changed since your last reply\nSince you last replied in this room, ${parts.join(" and ")}. ` +
          (table.length
            ? `What is on it now is under "On the room's table" above: read it again before you answer. `
            : `Nothing is on it now. `) +
          `Whatever you said earlier in this thread about what you had or did not have in front of you may no longer hold` +
          (moved.removed ? `; do not draw on what was taken off` : ``) + `.`;
      }

      // What in a loaded person fiche the member has not confirmed yet — of
      // their own fiches, not of those someone else put on the table.
      if (own.length) systemPrompt += noteComposer(conversationId, memberId, own);

      // Every loaded book, named with its calibre id: the chapters above are
      // bare text, and the tools want the id. Chapter numbers are the ones a
      // reader uses — 1-based over the real chapters, front and back matter
      // unnumbered — on every side: the headers above, the calibre tools'
      // `chapter` fields, and the book itself.
      const books = loadedBooks(memberId, conversationId, baked, mayShare);
      if (books.length) {
        systemPrompt += `\n\n## Books in this conversation\n${books.join("\n")}\n` +
          `Use these book_ids with the calibre tools; do not look the book up again or guess an id. ` +
          `Chapter numbers here, in the chapter headers above and in the calibre tools' \`chapter\` fields all count the same way: ` +
          `1-based over the book's real chapters, front and back matter unnumbered — so "chapter 3" is the chapter the book itself calls 3.`;
      }

      // A book loaded on the `progress` scope makes the conversation a reading
      // companion: the context stops where the reader stopped. Saying so —
      // with the chapter and the tool that moves it — is what lets "I've read
      // some more" work without the reader spelling out what to do.
      const tracked = trackedBooks(memberId, conversationId, baked, mayShare);
      if (tracked.length) {
        systemPrompt += `\n\n## Reading in progress\n${tracked.join("\n")}\n` +
          `The material above stops where the reader has stopped: never mention, summarise or allude to anything past that point, ` +
          `even if you know the work — being spoiled is the one failure they cannot undo. ` +
          `When they say they have read further, record it with the calibre \`set_reading_progress\` tool and say where you have moved them to. ` +
          `If they do not say how far, ask for the chapter before writing anything.`;
      }

      // The member's domain index (services/domainBriefs.ts): what Maurice
      // keeps on each part of their life, after the persona and the loaded
      // context so the cached prefix only moves when a brief does. Only in
      // the member's own conversation — never in a room, where another
      // participant would read them.
      if (countParticipants(conversationId) === 1) {
        // What the member has confirmed Maurice may know (services/lifeFacts.ts),
        // then the index of their domains. Both are theirs alone, so both are
        // held by the same one-participant rule.
        systemPrompt += factsForPrompt(memberId);
        systemPrompt += briefsForPrompt(memberId, userDisplayName);
        carriesDomainIndex = true;
        // A member who never imported a history may hear of the import once,
        // when it is relevant (design 4f; services/chatImport.ts). "" after.
        if (!alone) systemPrompt += importHintSection(memberId, userDisplayName);
      }
      // While domain proposals wait for the member (the app lists them): that
      // they exist, the rule, the tools. Only alone with Maurice, like the
      // index; empty when nothing waits.
      if (carriesDomainIndex && !alone) systemPrompt += proposalPromptSection(memberId, userDisplayName, memberLocale(memberId));

      // Library binaries (img/pdf) → real content blocks on the latest user turn.
      const attSeen = new Set<string>();
      const attachments: FileAttachment[] = [];
      const pushAtt = (atts: FileAttachment[]) => {
        for (const a of atts) {
          if (attSeen.has(a.name + a.base64.length)) continue;
          attSeen.add(a.name + a.base64.length);
          attachments.push(a);
        }
      };
      if (maurice) pushAtt(resolveMauriceAttachments(memberId, maurice, mayShare));
      if (project) pushAtt(resolveProjectAttachments(memberId, project, mayShare));
      pushAtt(resolveTableAttachments(conversationId, mayShare));
      pushAtt(resolveAttachments(memberId, conversationId, mayShare));
      attachBinaries(messages, attachments);
    } catch (err) {
      console.error("[claude] composer context failed:", (err as Error)?.message);
    }
  }

  // (The content-safety floor is appended after the context window is settled,
  // below — it has to be the very last thing in the system prompt.)

  // The clock goes at the very end of the message list, after attachBinaries has
  // found the latest real user turn (appending it earlier would hang this turn's
  // images off the reminder instead). Everything before it stays byte-stable
  // from one turn to the next, which is what makes the prefix cacheable.
  // A domain recognised in the member's turn: the app is told now, before a
  // word is written, and wears it as a pastille of its own; when the
  // neighbours are many and the brief was not read here, Maurice is told to
  // read it — at the tail, where nothing cached moves.
  const recognised = await recognising;
  // `card` keeps a client from drawing it among the turn's tool results.
  if (recognised && carriesDomainIndex) yield { type: "tool_data", tool: DOMAIN_RECOGNISED_TOOL, data: { card: DOMAIN_RECOGNISED_TOOL, ...recognised } };
  const incite = recognised?.strong && carriesDomainIndex && !briefAlreadyRead(conversationId, recognised.domain_id);
  // The conversation's documents, as they read now (services/
  // conversationDocuments.ts): at the tail too, since they change with every
  // edit. Someone who wrote in one by hand decides, like for what they put on
  // the table, whether this turn's provider reads it (INV-IA-01).
  const hasDocuments = !!memberId && listDocuments(conversationId).length > 0;
  const documentsWithheld = hasDocuments && handAuthors(conversationId).some((id) => !mayShare(id));
  const documents = hasDocuments ? documentsNote(conversationId, documentsWithheld) : { note: "", text: "" };
  // The note the member reads beside the thread, likewise
  // (services/conversationNotes.ts): its owner decides, when it is not theirs.
  const about = memberId ? joinedNote(conversationId, memberId) : null;
  const noteWithheld = !!about && !mayShare(about.ownerId);
  const beside = about ? noteNote(conversationId, about, noteWithheld) : { note: "", text: "" };
  const tailNotes = [
    incite ? recognitionNote(recognised!, userDisplayName) : "",
    documents.note,
    beside.note,
    alone ?? "",
  ].filter(Boolean);
  messages.push(timeReminder(tailNotes.join("\n\n"), [documents.text, beside.text].filter(Boolean).join("\n\n")));

  // Resolve the model for this turn, honouring the member's access: the
  // persona's preference if allowed, else the household default if allowed,
  // else their best available. (No member → just persona/default.) For the
  // everyday Maurice (no persona) the "preference" is the member's own everyday
  // model — foyer-mates can each run a different LLM for it.
  const resolved = turnModelId(memberId, maurice, config);
  if (!resolved) {
    yield { type: "text_delta", text: t(userLang, "chat.no_model_access") };
    yield { type: "done", message_id: crypto.randomUUID() };
    return;
  }
  const rec = getModel(resolved);
  // A model the roster does not hold has no provider to speak of: said as
  // such, rather than sent — or refused — in the name of a provider nobody
  // chose here.
  if (!rec) {
    console.warn(`[claude] turn for ${conversationId}: model ${resolved} is not in this household's list`);
    yield { type: "text_delta", text: t(userLang, "chat.no_model_access") };
    yield { type: "done", message_id: crypto.randomUUID() };
    return;
  }
  const isLocal = rec.tier === "local";
  const provider = rec.provider;
  trace.provider = provider;
  trace.model = resolved;
  // The member said no to this provider, or has not been asked about it yet
  // (services/aiConsent.ts): nothing is sent, and the reply says why.
  if (!isLocal && !aiAllowed(memberId, provider)) {
    yield { type: "error", message: t(userLang, memberId && getConsent(memberId) ? "chat.ai_consent_required" : "chat.ai_consent_unanswered", providerInfo(provider).name) };
    return;
  }
  // And each other participant's answer decides for their own words.
  if (!isLocal) withholdWords(messages, authors, memberId, provider);
  const temperature = maurice ? maurice.temp : undefined;
  // The reasoning choice — the persona's, or the household's factory setting
  // for the everyday Maurice — honoured only where the roster says the model
  // takes one; undefined means "send nothing, the provider decides".
  const choice = maurice ? maurice.thinking : config.everydayThinking;
  const thinking: boolean | undefined = rec?.thinking === "optional" && choice != null ? choice : undefined;

  // Which tool families may this turn use? (conversation → persona → household
  // → tier default). Filter the member's MCP tools to those families so a small
  // local model isn't handed all 100+ at once.
  // A provider that lives outside this repository (services/providerPlugins.ts)
  // takes text only unless it says it takes tools: then no family is gathered
  // for it, and none of the native tools below are kept.
  const plugin = providerPlugin(provider);
  const textOnly = !!plugin && !plugin.acceptsTools?.();
  const gathered: "all" | string[] = textOnly
    ? []
    : memberId
      ? resolveFamilies(conversationId, isLocal, memberId)
      : isLocal ? [] : "all";
  // In a room, what the member switched on for themselves is gathered too —
  // a participant's own choice is not the conversation's — and the roster is
  // then cut to what a room may hold (toolFamilies.roomToolAllowed).
  const ownInRoom = !textOnly && countParticipants(conversationId) > 1 ? roomChoice(conversationId, memberId) : null;
  const families: "all" | string[] =
    gathered === "all" || !ownInRoom ? gathered : [...new Set([...gathered, ...ownInRoom])];
  // Web search sends the query out of the house, to the household's search
  // provider (services/webSearch.ts): offered only to a member whose yes
  // covers that provider (services/aiConsent.ts).
  const searchWith = webSearchProvider();
  const wantsWeb = (families === "all" || families.includes("web")) && !!searchWith && aiAllowed(memberId, searchWith);
  // Reading a page by its address involves no one but the site itself: it
  // rides with the web family, whatever the consent to the search provider and
  // whether or not the household has a search key (services/webPage.ts).
  const wantsPages = families === "all" || families.includes("web");

  let mcp: McpSession | null = null;
  let mcpTools: McpTool[] = [];
  if (memberId && (families === "all" || families.length > 0)) {
    try {
      mcp = await McpSession.open(memberId);
      const all = await mcp.listTools();
      const expOK = canUseExperimental(memberId);
      // A room withholds the member-private families whatever the selection
      // says (toolFamilies.PRIVATE_ONLY): the corpus is one member's indexed
      // life and the others in the room would read it. Same rule as the briefs.
      const isRoom = countParticipants(conversationId) > 1;
      // The corpus is always on, so "does this turn hold it" no longer says
      // how much of it to hand over: its writing tools are never offered, and
      // its reading tools beyond search wait for a turn that asked for the
      // family by name (toolFamilies.corpusToolAllowed).
      const chosen = selectedFamilies(conversationId);
      const corpusExplicit = chosen === "all" || chosen.includes("corpus");
      mcpTools = (families === "all" ? all : all.filter((t) => toolInFamilies(t.name, families as string[])))
        .filter((t) => expOK || !isExperimentalTool(t.name)) // never hand experimental tools to ungated members
        // …and, of the rest, what reads a member's own data only on that
        // member's own choice in this conversation (toolFamilies.roomToolAllowed).
        .filter((t) => !isRoom || roomToolAllowed(t.name, conversationId, memberId))
        .filter((t) => corpusToolAllowed(t.name, corpusExplicit))
        // Writing a note when asked is everyday; deleting, publishing, and any
        // of it in a room wait for a turn that chose the family
        // (toolFamilies.notesToolAllowed).
        .filter((t) => notesToolAllowed(t.name, notesExplicit(isRoom ? ownInRoom ?? [] : chosen), isRoom))
        .filter((t) => !isServerOnlyTool(t.name)) // the server's own calls, never a model's
        // Tools render at the very front of the cached prefix, so their order has
        // to be stable: the MCP server makes no ordering promise, and a roster
        // that reshuffles between turns would invalidate the whole cache.
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch (err: any) {
      console.error("[claude] MCP unavailable:", err?.message);
      mcp = null;
      mcpTools = [];
    }
  }

  // The native tools of the domain proposals (services/domainProposals.ts):
  // four, while proposals of the member's wait, in a conversation they hold
  // alone with Maurice; none in a room. Appended after the MCP roster so the
  // cached prefix of a member with nothing waiting does not move.
  const domainTools: McpTool[] = carriesDomainIndex ? domainToolsFor(memberId) : [];
  mcpTools = [...mcpTools, ...domainTools];
  // And the two that go with them: reading a brief, and writing down a fact.
  if (carriesDomainIndex) mcpTools = [...mcpTools, domainBriefTool(), rememberFactTool()];

  // The member's own tools (services/memberTools.ts), from the servers they
  // added and left switched on: in the conversations they hold alone with
  // Maurice, never in a room — what a tool is handed leaves the household for
  // a third party the others present did not choose. After everything else,
  // so that adding a server moves nobody else's cached prefix.
  if (memberId && !alone && countParticipants(conversationId) === 1) {
    const taken = new Set(mcpTools.map((t) => t.name));
    mcpTools = [...mcpTools, ...memberToolsFor(memberId).filter((t) => !taken.has(t.name))];
  }

  // The member's files (services/fileTools.ts): alone with Maurice, once
  // there is something in them.
  if (memberId && countParticipants(conversationId) === 1) mcpTools = [...mcpTools, ...fileToolsFor(memberId), ...actionToolsFor(memberId, conversationId, provider, !!alone)];

  // Writing a document beside the thread, and changing one once there is one
  // (services/conversationDocuments.ts). Last of all: the roster of a
  // conversation without a document moves nobody's cached prefix.
  if (memberId && !documentsWithheld) mcpTools = [...mcpTools, ...documentTools(hasDocuments)];
  // And changing the note beside it, while there is one.
  if (about && !noteWithheld) mcpTools = [...mcpTools, ...noteTools()];

  if (textOnly) mcpTools = [];
  if (alone) mcpTools = mcpTools.filter((t) => isActionTool(t.name) || isDocumentTool(t.name) || onlyReads(t.name));

  // Now that the roster is settled, tell the model what it really holds.
  // The document tools are said in a line of their own: they belong to no
  // family, and the roster's "nothing else" would deny them.
  const holdsNoteTool = mcpTools.some((t) => t.name === EDIT_NOTE_TOOL);
  const holdsDocumentTools = mcpTools.some((t) => isDocumentTool(t.name));
  systemPrompt += textOnly ? NO_TOOLS_NOTICE : toolRosterNotice(mcpTools.map((t) => t.name).filter((n) => !isDocumentTool(n) && n !== EDIT_NOTE_TOOL && !isFileTool(n) && !isActionTool(n)), wantsWeb && hasWebSearch(), wantsPages, mcpTools.some((t) => isFileTool(t.name)));
  if (holdsDocumentTools) systemPrompt += DOCUMENT_TOOLS_NOTICE;
  if (holdsNoteTool) systemPrompt += noteToolNotice();
  if (mcpTools.some((t) => isFileTool(t.name))) systemPrompt += FILE_TOOLS_NOTICE;
  if (mcpTools.some((t) => isActionTool(t.name))) systemPrompt += ACTIONS_NOTICE;
  if (memberId && !textOnly) systemPrompt += waitingNotice(memberId, conversationId, provider);
  systemPrompt += corpusNotice(mcpTools.map((t) => t.name));
  systemPrompt += notesNotice(mcpTools.map((t) => t.name), userLang);
  systemPrompt += mailNotice(mcpTools.map((t) => t.name), memberId, userDisplayName);
  systemPrompt += memberToolsNotice(memberId, mcpTools.map((t) => t.name));

  // Fit the conversation to the model's window. `ctx` is what the roster says
  // (k tokens, admin-editable); Ollama is additionally capped by what we ask
  // of it per request. The head estimate uses the function-shaped roster for
  // every provider — same names, descriptions and schemas, different wrapper.
  {
    const ctxK = rec?.ctx && rec.ctx > 0 ? rec.ctx : 128;
    const contextTokens = provider === "ollama" ? Math.min(ctxK * 1024, OLLAMA_NUM_CTX) : ctxK * 1024;
    const toolText = JSON.stringify(mcpTools.map(mcpToolToFunction)) + (wantsWeb ? JSON.stringify(WEB_SEARCH_FUNCTION) : "") + (wantsPages ? JSON.stringify(READ_WEB_PAGE_FUNCTION) : "") + JSON.stringify(mauriceDocsFunction());
    const headTokens = estimateText(systemPrompt + CONTENT_SAFETY_FLOOR + WINDOW_NOTICE) + estimateText(toolText);
    const fitted = windowMessages(conversationId, messages, ids, {
      contextTokens, headTokens, replyTokens: replyReserve(contextTokens, config.maxTokens),
    });
    messages = fitted.messages;
    if (fitted.windowed) systemPrompt += WINDOW_NOTICE;
  }
  // A conversation Maurice opened starts with his own message; the providers
  // want a user turn first. After the window, so the lead is never dropped
  // while the opener stays.
  messages = ensureUserFirst(messages);

  // Non-negotiable content-safety floor — appended LAST so no persona prompt or
  // loaded context above can strip or out-prioritize it (covers every provider).
  systemPrompt += CONTENT_SAFETY_FLOOR;

  if (plugin) {
    // The same roster the other paths hand over, or none at all.
    const tools: ProviderTool[] = [];
    if (!textOnly) {
      const fns = mcpTools.map(mcpToolToFunction);
      if (wantsWeb && hasWebSearch()) fns.push(WEB_SEARCH_FUNCTION);
      if (wantsPages) fns.push(READ_WEB_PAGE_FUNCTION);
      fns.push(mauriceDocsFunction());
      for (const f of fns) tools.push({ name: f.function.name, description: f.function.description ?? "", inputSchema: f.function.parameters });
    }
    yield* runPluginTurn(plugin, resolved, systemPrompt, toTextMessages(messages), tools, mcp, userLang, conversationId, signal, memberId);
    return;
  }
  // A roster row whose provider nothing here answers for — a plugin that is no
  // longer loaded. Said as such: falling through would send the turn, and the
  // conversation with it, to Anthropic under a model id it never had.
  if (provider !== "ollama" && provider !== "anthropic" && !isOpenAIStyle(provider)) {
    yield { type: "error", message: t(userLang, "chat.provider_unavailable", provider) };
    return;
  }

  // Local (Ollama) — private, on the Mac mini. Selected tool families only.
  if (provider === "ollama") {
    const tools = mcpTools.map(mcpToolToFunction);
    if (wantsWeb && hasWebSearch()) tools.push(WEB_SEARCH_FUNCTION);
    if (wantsPages) tools.push(READ_WEB_PAGE_FUNCTION);
    tools.push(mauriceDocsFunction());
    yield* runOllamaAgentic(resolved, systemPrompt, toTextMessages(messages), tools, mcp, config.maxTokens, userLang, conversationId, signal, thinking, memberId);
    return;
  }

  // OpenAI / Mistral / Z.ai / Scaleway — OpenAI-compatible Chat Completions.
  if (isOpenAIStyle(provider)) {
    const baseUrl = openaiStyleBaseUrl(provider, config);
    const key = openaiStyleKey(provider, config);
    if (!key) {
      const label = OPENAI_STYLE_LABEL[provider]!;
      yield { type: "text_delta", text: t(userLang, "chat.no_provider_key", label) };
      yield { type: "done", message_id: crypto.randomUUID() };
      return;
    }
    const tools = mcpTools.map(mcpToolToFunction);
    if (wantsWeb && hasWebSearch()) tools.push(WEB_SEARCH_FUNCTION);
    if (wantsPages) tools.push(READ_WEB_PAGE_FUNCTION);
    tools.push(mauriceDocsFunction());
    yield* runOpenAIAgentic(
      baseUrl, key, resolved, systemPrompt,
      toOpenAIMessages(messages, !!rec?.vision),
      tools, mcp, temperature, userLang, provider, conversationId, signal, thinking, memberId,
    );
    return;
  }

  // Anthropic — needs a key; without one, fall back to echo mode.
  if (!config.apiKey) {
    const lastUserMsg = getMessages(conversationId).filter((m) => m.role === "user").pop();
    const echo = lastUserMsg
      ? t(userLang, "chat.echo_mode_said", lastUserMsg.content)
      : t(userLang, "chat.echo_mode");
    for (const word of echo.split(" ")) {
      if (signal?.aborted) break;
      yield { type: "text_delta", text: word + " " };
      await new Promise((r) => setTimeout(r, 30));
    }
    yield { type: "done", message_id: crypto.randomUUID() };
    return;
  }

  // Cloud tool set: web search (if selected) + the family-filtered MCP tools
  // + the documentation tool, always.
  const tools: any[] = [];
  if (wantsWeb && hasWebSearch()) tools.push(WEB_SEARCH_TOOL);
  if (wantsPages) tools.push(READ_WEB_PAGE_TOOL);
  for (const t of mcpTools) tools.push(mcpToolToAnthropic(t));
  tools.push(mauriceDocsTool());

  // Breakpoint 2 of 3: the end of the conversation history. `messages` ends with
  // the time reminder, so the message before it is the last real turn — cache up
  // to there and the next turn reads everything said so far instead of re-paying
  // for it. (Nothing to mark on the very first turn of a thread.)
  if (messages.length >= 2) breakpointOn(messages[messages.length - 2]);

  // Breakpoint 3 of 3: the tail, moved along as the loop appends tool results, so
  // each round reads the previous round's prefix rather than re-sending it at
  // full price. Starts on the time reminder; the loop hands it forward.
  let tailBlock = breakpointOn(messages[messages.length - 1]);

  // Token/cost accounting for this turn, accumulated across every agentic round
  // (each round is a separate billed request) and reported once at the end.
  const usage = newUsage("anthropic", resolved);
  const calls: ToolCallLog[] = [];
  // Counted for the whole turn, across its rounds (services/lifeFacts.ts).
  const factsProposed = { n: 0 };
  // Likewise the turn's, not the round's: what it has already looked up, and
  // what is left of its search budget (services/searchBudget.ts).
  const searches = newSearchLedger();

  function* reportUsage(): Generator<StreamEvent> {
    if (hasUsage(usage)) yield { type: "usage", usage: priceUsage(usage) };
  }

  try {
    for (let round = 0; round <= roundCap(calls); round++) {
      // Past the cap: one round to answer, none to look anything else up.
      const answerOnly = round === roundCap(calls);
      // The fuse — see the twin of this check in the OpenAI-compatible loop.
      const budget = budgetVerdict("anthropic", resolved, priceUsage(usage).cost ?? 0, memberId);
      if (!budget.ok) {
        yield* reportUsage();
        yield { type: "error", message: budget.reason };
        return;
      }
      usage.rounds++;
      const body: any = {
        model: resolved,
        max_tokens: config.maxTokens,
        // Breakpoint 1 of 3. Tools are rendered ahead of the system prompt, so
        // this single marker caches the whole fixed head of the request: the tool
        // roster, the persona, the loaded context and the safety floor.
        system: [{ type: "text", text: systemPrompt, cache_control: EPHEMERAL }],
        messages,
        stream: true,
      };
      // The 4.7+ models refuse a temperature outright (services/anthropicParams.ts).
      if (temperature !== undefined && anthropicTakesTemperature(resolved)) body.temperature = temperature;
      if (tools.length) body.tools = tools;
      if (answerOnly && tools.length) body.tool_choice = { type: "none" };
      // Adaptive thinking is the one on-mode of the 4.6+ family (the fixed
      // budget is gone from the newer models); a temperature is refused beside
      // it, so the persona's creativity yields to its choice to reason. "Off"
      // takes a different form per generation, and so does no choice — see
      // services/anthropicParams.ts. The blocks come back with a signature and
      // are replayed as-is in the tool rounds below — see contentBlocks.
      Object.assign(body, thinkingBody("anthropic", thinking, resolved));
      if (thinking === true) delete body.temperature;

      const roundStarted = performance.now();
      const roundUsage = { prompt: 0, cached: 0, completion: 0 };
      const response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": config.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
        signal,
      });

      // Every exit from here on reports first. A turn that dies in round three
      // still spent rounds one and two, and a request that fails is exactly when
      // someone wants to know what it cost — reporting only on the happy path
      // makes an expensive failure look free.
      if (!response.ok) {
        if (answerOnly) break; // the old line stands in; see the OpenAI-style loop
        const errBody = await response.text();
        if (errBody.includes("credit balance is too low")) {
          yield { type: "text_delta", text: t(userLang, "chat.out_of_credits") };
          yield* reportUsage();
          yield { type: "done", message_id: crypto.randomUUID() };
          return;
        }
        yield* reportUsage();
        yield { type: "error", message: `Anthropic API error ${response.status}: ${errBody}` };
        return;
      }

      const reader = response.body?.getReader();
      if (!reader) {
        yield* reportUsage();
        yield { type: "error", message: "No response body" };
        return;
      }

      const decoder = new TextDecoder();
      let buffer = "";

      // Accumulators for this assistant turn.
      const contentBlocks: any[] = []; // final assistant content (text + tool_use)
      const blockState: Record<number, { type: string; text?: string; id?: string; name?: string; partialJson?: string; thinking?: string; signature?: string; data?: string }> = {};
      let stopReason: string | null = null;
      let failed = false;
      // Output tokens already credited to `usage` for this round, so the running
      // total from message_delta can be applied as a delta rather than a sum.
      let roundOutput = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const data = line.slice(6).trim();
          if (!data || data === "[DONE]") continue;

          let event: any;
          try {
            event = JSON.parse(data);
          } catch {
            continue;
          }

          // Anthropic reports usage in two places: the input side (and any
          // cache activity) arrives up front on message_start, the final output
          // count on message_delta. Both are per-round, so they accumulate.
          if (event.type === "message_start") {
            const u = event.message?.usage;
            if (u) {
              usage.input += u.input_tokens ?? 0;
              roundOutput = u.output_tokens ?? 0;
              usage.output += roundOutput;
              usage.cache_read += u.cache_read_input_tokens ?? 0;
              usage.cache_write += u.cache_creation_input_tokens ?? 0;
              roundUsage.cached = u.cache_read_input_tokens ?? 0;
              roundUsage.prompt = (u.input_tokens ?? 0) + roundUsage.cached + (u.cache_creation_input_tokens ?? 0);
            }
          } else if (event.type === "content_block_start") {
            const idx = event.index;
            const cb = event.content_block;
            if (cb?.type === "text") {
              blockState[idx] = { type: "text", text: "" };
            } else if (cb?.type === "tool_use") {
              blockState[idx] = { type: "tool_use", id: cb.id, name: cb.name, partialJson: "" };
            } else if (cb?.type === "thinking") {
              // The reasoning stays private: only an activity signal reaches
              // the client. The block itself is kept, signature included, so
              // a tool round can hand the turn back to the model unchanged.
              blockState[idx] = { type: "thinking", thinking: "", signature: "" };
              yield { type: "thinking" };
            } else if (cb?.type === "redacted_thinking") {
              blockState[idx] = { type: "redacted_thinking", data: cb.data || "" };
            }
          } else if (event.type === "content_block_delta") {
            const idx = event.index;
            const st = blockState[idx];
            if (!st) continue;
            if (event.delta?.type === "text_delta") {
              st.text = (st.text || "") + event.delta.text;
              yield { type: "text_delta", text: event.delta.text };
            } else if (event.delta?.type === "input_json_delta") {
              st.partialJson = (st.partialJson || "") + (event.delta.partial_json || "");
            } else if (event.delta?.type === "thinking_delta") {
              st.thinking = (st.thinking || "") + (event.delta.thinking || "");
              yield { type: "thinking" };
            } else if (event.delta?.type === "signature_delta") {
              st.signature = (st.signature || "") + (event.delta.signature || "");
            }
          } else if (event.type === "content_block_stop") {
            const idx = event.index;
            const st = blockState[idx];
            if (!st) continue;
            if (st.type === "text") {
              contentBlocks.push({ type: "text", text: st.text || "" });
            } else if (st.type === "thinking") {
              contentBlocks.push({ type: "thinking", thinking: st.thinking || "", signature: st.signature || "" });
            } else if (st.type === "redacted_thinking") {
              contentBlocks.push({ type: "redacted_thinking", data: st.data || "" });
            } else if (st.type === "tool_use") {
              let input: any = {};
              try {
                input = st.partialJson ? JSON.parse(st.partialJson) : {};
              } catch {
                input = {};
              }
              contentBlocks.push({ type: "tool_use", id: st.id, name: st.name, input });
            }
          } else if (event.type === "message_delta") {
            if (event.delta?.stop_reason) stopReason = event.delta.stop_reason;
            // message_delta carries the round's final output count. message_start
            // already contributed its (partial) figure, so replace rather than
            // add: subtract what we counted for this round and add the total.
            if (event.usage?.output_tokens != null) {
              usage.output += event.usage.output_tokens - roundOutput;
              roundOutput = event.usage.output_tokens;
            }
          } else if (event.type === "error") {
            if (answerOnly) { failed = true; break; }
            // message_start has already reported this round's input tokens, and
            // earlier rounds are fully billed — report before bailing.
            yield* reportUsage();
            yield { type: "error", message: event.error?.message || "Unknown error" };
            return;
          }
        }
        if (failed) break;
      }

      roundUsage.completion = roundOutput;
      logRound(
        { conversationId, provider: "anthropic", model: resolved, round },
        performance.now() - roundStarted, roundUsage,
        contentBlocks.filter((b) => b.type === "tool_use").length,
      );

      // Nothing usable from the answer round — it failed, stayed silent, or
      // asked for another tool, which does not run.
      const wrote = contentBlocks.some((b) => b.type === "text" && b.text);
      if (answerOnly && (failed || stopReason === "tool_use" || !wrote)) break;

      // Not a tool turn → we're done.
      if (stopReason !== "tool_use") {
        yield* reportUsage();
        yield { type: "done", message_id: crypto.randomUUID() };
        return;
      }

      // Record the assistant turn (text + tool_use blocks), then run the tools.
      messages.push({ role: "assistant", content: contentBlocks });

      const toolUses = contentBlocks.filter((b) => b.type === "tool_use");
      const toolResults: any[] = [];
      const heldA = heldForPeople(toolUses.map((tu: any) => ({ name: tu.name, input: tu.input || {} })));
      for (const [i, tu] of toolUses.entries()) {
        // Stopped between two tool calls: the rest runs for nobody.
        if (signal?.aborted) { yield* reportUsage(); return; }
        if (heldA.has(i)) {
          toolResults.push({ type: "tool_result", tool_use_id: tu.id, content: HELD_FOR_PEOPLE, is_error: false });
          continue;
        }
        yield { type: "tool_call", tool: tu.name, status: "start" };
        const r = await executeTool(tu.name, tu.input || {}, mcp, { conversationId, provider: "anthropic", round, memberId, factsProposed, searches, offered: offeredTools(tools), signal });
        yield { type: "tool_call", tool: tu.name, status: "end" };
        calls.push({ tool: tu.name, ok: !toolFailed(r) });
        // Surface the structured result on a model-untouched channel so the
        // client can render the actual rows next to Maurice's narration.
        if (r.data != null) yield { type: "tool_data", tool: tu.name, data: r.data };
        toolResults.push({
          type: "tool_result",
          tool_use_id: tu.id,
          content: r.text,
          is_error: r.isError,
        });
      }

      // After the tool_result blocks, where Anthropic wants any text beside them.
      if (round === roundCap(calls) - 1) {
        logToolCapHit(conversationId, "anthropic", round + 1, calls);
        toolResults.push({ type: "text", text: LAST_ROUND_NOTICE });
      }
      messages.push({ role: "user", content: toolResults });

      // Hand the tail breakpoint to the results just appended, so the next round
      // reads this one's prefix. Moved rather than added: the cap is four, and a
      // marker left behind on every round would blow through it by round four.
      // The new marker sits a couple of blocks past the old one, well inside the
      // twenty-block window the API looks back over to find the prior entry.
      if (tailBlock) delete tailBlock.cache_control;
      tailBlock = breakpointOn(messages[messages.length - 1]);
      // loop again with the tool results appended
    }

    // The answer round gave nothing usable.
    yield {
      type: "text_delta",
      text: t(userLang, "chat.stopped_tool_steps_more"),
    };
    yield* reportUsage();
    yield { type: "done", message_id: crypto.randomUUID() };
  } catch (err: any) {
    // Client cancelled (⏹ Stop) → the fetch was aborted. Report what the rounds
    // that did complete cost — the route persists the partial turn, so dropping
    // the usage here would make a stopped turn look free. Anything that isn't a
    // cancellation is a real error.
    yield* reportUsage();
    if (signal?.aborted || err?.name === "AbortError") return;
    yield { type: "error", message: err.message || "Stream failed" };
  }
}
