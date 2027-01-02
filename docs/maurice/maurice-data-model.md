---
title: The data model
date: '2027-01-02'
flags: []
locale: en
description: 'The SQLite schema behind the chat engine: identity, conversations, files,
  notes sharing, personas, models — the design decisions it encodes, and the data-api''s
  own tables.'
tags:
- maurice
- documentation
- architecture
- data-model
icon: database
parent: maurice-docs
---

# The data model

One **SQLite** file (`maurice.db`, WAL mode, in the Maurice home `~/.maurice/`) holds the chat engine's state. The whole schema is defined and migrated in one place — `server/src/db.ts` — as a sequence of `CREATE TABLE IF NOT EXISTS` plus append-only `ALTER`/backfill blocks (no migration framework; each change is an idempotent guarded statement). The [[maurice-server|data-api]] keeps its own tables in separate files under `~/.maurice/data/` — see *The data-api's databases* below. This note is mostly the **chat-engine** schema.

## Identity & household

| Table | Key columns | Notes |
|---|---|---|
| `households` | one row `id='default'`; `api_key`, `openai_api_key`, `mistral_api_key`, `zai_api_key`, `lyceum_api_key`, `inference_coop_api_key`, `provider_before_own_key` (JSON: what a hosted household thought with before its admin's own key), `fal_api_key`, `default_model`, `max_tokens`, `everyday_thinking` (nullable 0/1, seeded 0), `ollama_host`, `default_tool_families`, `color`, `icon`, `providers_seeded`, `zai_seeded`, `scaleway_seeded`, `lyceum_seeded`, `inference_coop_seeded`, `vision_seeded`, `thinking_seeded`, `spend_cap_daily_usd`, `spend_cap_system_daily_usd`, `budget_monthly_eur`, `terminal_budget_eur` (what Maurice CLI may spend in a month; null = nothing) | **A server is one household.** `everyday_thinking` is the everyday Maurice's reasoning choice — the conversation with no persona has no place in the apps to set anything, so its settings come "from the factory" and are corrected in the admin console only. Multiple households is a multi-*server* feature (the app's foyer switcher, and at home one launchd agent per extra household), not multiple rows. `color`/`icon` give the foyer its identity; the `*_seeded` flags guard the one-time model seeds so a deleted model stays deleted. `public_pages` (1 by default, 8 October 2026): no longer read since 26 October 2026 — every member publishes to the household's public pages, `/@<member>/`, a child once allowed (`users.may_publish`); see [[maurice-server]]. |
| `users` | `id`, `username` (unique), `display_name`, `role ∈ {admin,standard,guest}`, `password_hash`, `pin_hash`, `avatar_color`, `avatar_url`, `profile_text`, `notes_domain`, `experimental_tools`, `everyday_model`, `is_child`, `may_publish` | `may_publish` (0 by default, 26 October 2026) = a child the admin allows to publish; read for children only. `everyday_model` = the member's preferred model for the unspecialized Maurice (null → household default). `username` is also the name of the member's notes directory (`~/.maurice/gardens/<username>/`). |
| `member_devices` | `install_id` + `user_id` (PK), `platform`, `model`, `os_version`, `app`, `app_version`, `first_seen_at`, `last_seen_at` | The devices a member uses the apps on, as each app reports itself (28 October 2026): kind (iOS, iPadOS, macOS, Android…), the maker's model code, system and app versions; one row per install, its id made up by the app. In the member archive; gone with the member. |
| `user_preferences` | `user_id` (PK), `theme`, `serif_font`, `density`, `palette`, `locale`, `device_locale`, `export_conversations` | Per-member app appearance and language (`locale` null = follow the device); `device_locale`, the device's base language as the Apple app last reported it (since 28 October 2026), which is what applies while `locale` is null; whether the night's export into the member's notes writes their conversations (off by default, 17 October 2026). |

Anthropic's key stays in `households.api_key`; the other providers got their own columns as they were added (`openai_api_key`, `mistral_api_key`, `zai_api_key`, `scaleway_api_key`, `lyceum_api_key`, `inference_coop_api_key`).

## Auth & devices

| Table | Key columns | Purpose |
|---|---|---|
| `sessions` | `id`, `user_id`, `device_id`, `install_id`, `created_at`, `last_used_at`, `expires_at`, `api_token_id` | Opaque session tokens, kept under their hash. `install_id` (18 December 2026) is the install the session is used from, as the app names itself in `member_devices`: set when the app reports what it runs on, null until then, `''` for the rows from before the column. `api_token_id` names the API token that opened a browser session. |
| `api_tokens` | `id`, `user_id`, `token_hash` (unique), `token_plain` (self-service only), `label`, `scope ∈ {mcp,health,full,git,projects}` | `maur_*` bearer tokens; the self-service MCP token is recoverable so all of a member's devices show the same one, and so is the `git` token (label `git-clone`, 17 October 2026), which opens the clone of the member's notes and nothing else. A `projects` token (1 January 2027) is one terminal's, let in from the app; it opens `/api/workshop` and nothing else, and its clear text is not kept. |
| `invite_codes` | `code` (PK), `user_id`, `expires_at` | Admin hands one to a member to enroll a device; reusable within the window, revocable by deleting the row. |
| `account_events` | `id`, `user_id` (cascade), `kind ∈ {device_by_code, device_at_request, household_export, operator_logs, operator_data, tool_server_added}` (no CHECK since 22 November 2026: the table is rebuilt once), `reason`, `subject` (2 January 2027: what the line is about, here « Name (host) » of a tool server), `created_at`, `seen_at` (a quiet line is born read), `pushed_at` (no longer written) | The register of interventions: what the admin or the operator did that reached into a member's account, with the reason, and since 2 January 2027 each tool server added to it (`services/accountEvents.ts`). `invite_codes` carries the admin's `purpose` and `reason` to the line its use leaves. |
| `household_exports` | `token_hash` (PK), `path`, `filename`, `bytes`, `expires_at` | The one whole-household archive waiting for its single download (`services/householdExportLinks.ts`). |
| `household_invites` | `code` (PK), `created_by`, `expires_at`, `used_by`, `used_at` | An open invitation: brings someone who isn't a member yet, who names themselves on arrival. Single use; the row stays as the record of who came in by it. |
| `mail_accounts` | `id`, `member_id` (cascade), `address` (unique per member), `name`, `provider`, `host`, `port`, `security`, `username` (all optional — the `email` tool guesses them from the domain), `secret`, `state` ∈ `unchecked`/`ok`/`error`, `last_error`, `checked_at`, `created_at`, `updated_at` | A member's mailbox, added by the member themselves (25 September 2026, `services/mailAccounts.ts`). `secret` is the password sealed with AES-256-GCM (`v1:` + base64 of IV, tag, ciphertext) under the **household key**: `MAURICE_SECRET_KEY` (32 bytes, hex or base64) when set, else `secret.key` in the app dir, created on first use, mode 0600. A copy of `maurice.db` without the key carries no usable password; the household archive carries the key. No route returns `secret`; only the loopback route the tool reads decrypts it. |
| `contact_accounts` | `id`, `member_id` (cascade), `url` (null = the provider's own address), `username`, `name`, `provider`, `secret`, `state` ∈ `unchecked`/`ok`/`error`, `last_error`, `checked_at`, `synced_at`, `cards`, `created_at`, `updated_at` | A member's address book, a CardDAV login added by the member (27 September 2026, lot 2 of `specs/contacts.md`, `services/contactAccounts.ts`). `secret` sealed exactly as `mail_accounts.secret`, never returned. |
| `member_tool_servers` | `id`, `member_id` (cascade), `name`, `slug` (unique per member; the tools' prefix is `x_<slug>`), `url` (unique per member), `auth_header` (null = `Authorization: Bearer`), `auth` ∈ `token`/`oauth`, `secret`, `oauth`, `enabled`, `state` ∈ `unchecked`/`ok`/`error`, `last_error`, `checked_at`, `tools` (JSON: what the server last listed, already named and bounded), `dropped`, `created_at`, `updated_at` | A member's own MCP server (20 November 2026, `services/memberTools.ts`). `secret` is the token — pasted by the member, or the access token of a sign-in — sealed exactly as `mail_accounts.secret` and never returned; empty when the server asks for none. `oauth`, sealed the same way, holds what renews a sign-in: the client Maurice registered, the token endpoint, the refresh token, the expiry. |
| `contact_cards` | `id`, `account_id` (cascade), `member_id` (cascade), `href`, `etag`, `uid`, `full_name`, `nickname` (JSON), `org`, `emails` (JSON, lowercased), `phones` (JSON) | The cards of those address books as last read, replaced whole at every read of an account; a read that fails keeps the last good cards. Nothing is written back to the server. |
| `device_tokens` | `token` (PK), `user_id`, `platform`, `household_tag`, `p256dh`, `auth`, `session`, `entries` | Push: an APNs token, or a Web Push endpoint URL with its subscription keys (`p256dh`, `auth`, since 21 October 2026); `household_tag` routes a tap to the right foyer in a multi-household app; `session` is the key of the session the device registered under, and the row goes when that session ends (28 November 2026). `entries` (7 December 2026): 1 when the app on the device shows the member's entries whatever its platform — the Maurice app with Carnet as a section — so a push about an entry reaches it. |
| `devices` | `id`, `household_id`, `name`, `pairing_token` (unique), `paired_at` | Programmatic device pairing. |
| `guest_contacts` | `guest_user_id` + `member_id` (PK) | The people a guest may reach; enforced both directions. |
| `erasures` | `id`, `member_id` (no FK — the member may be gone), `scope ∈ {data,account}`, `erased_at`, `pending` | The register of erasures (3 October 2026, `services/memberErase.ts`): an opaque id and a date, nothing that says who. `pending` holds the path of the member's notes while the corpus step waits for the gateway, and is emptied when it succeeds. |
| `member_imports` | `member_id` (cascade) + `archive_id` (PK), `imported_at` | A member archive goes into an account once (`services/memberArchive.ts`). Emptied by an erasure, so a member can take their own archive back in. |

## Conversations & messages

| Table | Key columns | Notes |
|---|---|---|
| `conversations` | `id`, `user_id` (owner), `title`, `maurice_id` (bound persona, null = everyday), `origin` (null, `'anthropic'` or `'chatgpt'` for imports), `imported_at` (nullable; the wall-clock of the import, 19 September 2026), `tool_families` (JSON, nullable), `context_from` (nullable message id), `opened_by ∈ {member,maurice}` | `origin='anthropic'` marks a thread imported from a Claude export → the sidebar badge. `context_from` is where the model's window starts once the history outgrew it — see [[maurice-server]]. `opened_by` (19 September 2026) is who started the thread: `member`, or `maurice` for a conversation he opened himself — the operator's hand (`POST /api/admin/conversations/open`) or, since the same evening, the night that proposes domains (`services/domainMapping.ts`); such a conversation is where the `domains__*` tools exist. A conversation Maurice opened is never read by the mapping. `imported_at` is what lets the briefs' night read an imported conversation whose messages predate its `read_until`: set by the corpus importer (`chat_import.py`), compared with the brief's `updated_at` (`services/domainBriefs.ts`). |
| `messages` | `id`, `conversation_id`, `role ∈ {user,assistant,system}`, `content`, `edited_at` (when its author last changed it), `author_id` (human author, null for Maurice), `maurice_id` (which persona produced the turn), `model`, `data` (JSON `[{tool,data}]`), `usage` (JSON), `links` (JSON link cards a member's message was sent with) | Two id columns matter: `author_id` (who said it) and `maurice_id` (which Maurice answered) drive per-message avatars and the "who participated" cluster. `data` is the frozen tool-result payload for the [[maurice-chat|data-card]] channel; `usage` is what the turn cost — tokens, cache reads and writes, and a priced figure when the model has a price on file. |
| `link_previews` | `url_key` (the address's canonical form, PK), `url`, `canonical`, `title`, `site`, `description`, `image` (a file under `link-images/`), `html` (the page Safari rendered, when shared from it), `read`, `fetched_at` | A link's card, read once by the household for everyone (`services/linkCards.ts`); read again after a week, or an hour when the page could not be read. The `html` is what an addition to a Carnet from the card saves. |
| `messages_fts` | FTS5, external-content over `messages.content`, `unicode61 remove_diacritics 2` | Kept in step by three triggers (insert, delete, update of content — cascades included), so no write path knows it exists; rebuilt once when the virtual table is first created on an existing install. What the sidebar search and the composer's picker query. |
| `conversation_summaries` | `conversation_id` (PK, cascades), the summary, `transcript_hash`, model, timestamps | One row per thread; keyed on a hash of the transcript it was made from, so a continued thread reads as stale and a fresh summary replaces the old one. See [[maurice-composer]]. |
| `conversation_participants` | `conversation_id` + `member_id` (PK), `role ∈ {owner,member}`, `last_read_at`, `tool_families`, `muted` | Membership for rooms; `last_read_at` drives the per-foyer unread roll-up; `tool_families` (26 November 2026) is what a participant who did not open the room switched on for themselves there, and goes with the participation; `muted` (30 December 2026): this participant wants no notification from it. A 1:1 chat is just a room with one human. |
| `reports` | a report filed on a shared-room message: target, reporter, status, category | Operator-only moderation; never on a private 1:1. |
| `ai_reply_reports` | a reply of Maurice's reported from any conversation (29 October 2026): reporter, conversation and message ids, reason, note, and a **copy** of the reply and of the question before it | What the operator reads instead of the conversation; handling it removes nothing. |
| `ai_consent` | one row per member (29 October 2026): `accepted` or `declined`, the providers a yes covers (JSON), when | The member's answer about AI providers; read by the server and the Python tools before sending their data out (`services/aiConsent.ts`). No row = not asked yet, refused like a no (since 1 December 2026). |

| `conversation_documents` | `id` (`doc_…`), `conversation_id` (cascades), `title`, `content` (Markdown), `version`, `created_by`, `updated_by`, `updated_via` ∈ `maurice`/`member`, `editing_by`, `editing_until`, `hand_authors` (JSON list of member ids) | A conversation's documents (15 December 2026, `services/conversationDocuments.ts`): the text Maurice writes and revises beside the thread. `editing_*` is the hold of whoever is changing it by hand, two minutes unless renewed. At most ten per conversation, 200 000 characters each. |
| `conversation_notes` | `conversation_id` (PK, cascades), `owner_id`, `slug`, `joined_at` | The note a conversation is about (30 December 2026, home household; [[maurice-shared-gardens]]). |
| `conversation_note_changes` | `id`, `conversation_id` (cascades), `owner_id`, `slug`, `member_id`, `state` ∈ `applied`/`proposed`/`undone`/`refused`/`replaced`/`outdated`, `title_before`, `text_before`, `title_after`, `text_after`, `created_at` | What Maurice changed or proposed in it, the last twenty of a conversation; gone with the note. |
| `conversation_document_versions` | `document_id` + `version` (PK, cascades), `title`, `content`, `author_id`, `via`, `created_at` | Each state a document went through, the last fifty kept; who wrote in one by hand is read from here and from the document's own `hand_authors` — which outlives the versions — when deciding whether the document may go to a provider. |

Index: `messages(conversation_id, created_at)` and `conversations(user_id, updated_at DESC)`. The schema version is 3 since `hand_authors` (17 December 2026); 2 came with the documents' tables.

| Table | Key columns | Notes |
|---|---|---|
| `spend_ledger` | `id`, `at`, `provider`, `model`, `cost_usd`, `own_key_eur` (a terminal call on a key of the admin's own, billed to nobody here; counts against `terminal_budget_eur` alone), `user_id`, `job_id`, `purpose` | A row per billed turn, written by `addMessage` alongside `messages.usage` — and, since 19 September 2026, a row per night call of the domain briefs, with `user_id = 'system'`: Maurice's own spending, on nobody's turn, under the night's cap (`households.spend_cap_system_daily_usd`). Duplicated on purpose: summing a JSON column across every message an instance ever held is the wrong shape for something consulted *before each agentic round*, and a deleted message must not un-spend its money. Read only by the spending fuse (see [[maurice-server]]); a household with no cap set writes to it and never reads it. Since 26 September 2026 (lot 3 of the mail import) `job_id TEXT` (indexed with `at`) says which job spent it when a job did — the mail reading of lot 4 will write its rows under the id of the `reading` job in the member's own store, as the member — and `spentOnJob(jobId)` sums one job over its life for the operator; a chat turn leaves it null, and the caps still count every row. Since 28 October 2026 `purpose` says what the row was spent on: `chat` for a member's turn, otherwise the kind of Maurice's own work (`mail`, `domains`, `suggestions`, `articles`, `books`, `life`, `carnet`, `dictation`, `docs`, `ancillary`); null on older rows. The hosted fleet's counters split a household's spend by it. |
| `mail_conversations` | `member_id` (PK), `conversation_id`, `opened_at`, `reading` ∈ `pending`/`approved`/`declined`, `decided_at` | The conversation Maurice opened with a member's mailbox numbers (26 September 2026, `services/mailApproval.ts`), one per member: written by the night when it opens one, filled once at boot from `mail-nightly.json` for those opened before. It is the grant of the native `mail__approve_reading` tool — the tool exists in that conversation and nowhere else — and `reading` mirrors, by the server's hand alone, the word the `email` tool recorded in the member's store, so a turn knows where things stand without a gateway call. The job itself is the tool's row, never one here. No foreign key on `member_id`, like the ledger's `user_id`. |
| `mail_reading_consent` | `member_id` (PK, cascade), `reading` ∈ `approved`/`declined`, `decided_at` | The member's word on the reading of their mail, since 10 October 2026 — given on the card under Settings → Mail, mirrored here by the server. Filled from `mail_conversations` for the members who had answered there; that table is read by nothing since and stays as the record of which conversation it was. |
| `entry_suggestions` | `id`, `member_id`, `conversation_id`, `message_id`, `kind`, `key`, `title`, `year`, `subtitle`, `image`, `public`, `candidates` (JSON), `existing`, `note`, `state` ∈ `proposed`/`kept`/`dismissed`, `kept_path`, `query`, `seen` (JSON) | What a conversation offers the member to keep in their notes (9 October 2026, `services/entrySuggestions.ts`; see [[maurice-chat]]). Unique on `(conversation_id, kind, key)`: one row per subject per conversation, a second mention updating its note. `key` is the entry's path in the member's notes when there is one, else `id:<provider id>`, else `title:<normalised title>`; a kept row takes that path. Also the member's memory of refusals: a `dismissed` `(member_id, kind, key)` is never offered again, which is why deleting a conversation removes only its `proposed` rows. Nothing here is in the member's notes until `kept`. `query` is the last term searched when the member asked for another look, `seen` every candidate id already shown, which another look does not bring back (14 October 2026). `kind` is a collection of the notes: one of the seven the pass names on its own, or the collection of the entry the conversation is held from (`conversations.entry_ref`, `<collection>/<locale>/<slug>` or null, 9 October 2026 — set when Carnet opens a conversation from an entry). |

The ledger is what makes an answer possible to the question §4 of
[[maurice-commercialisation]] says nothing can answer today — *what has this
instance spent* — but it is not yet aggregation by member or by month, and it
holds no quota or balance. It is a fuse's fuel gauge, not a statement.

## Files

| Table | Key columns |
|---|---|
| `folders` | `id`, `user_id`, `parent_id` (self-FK, nestable), `name`, plus what ties the row to the disk (inode, birth time, `missing_at`), `whole`, the trash |
| `files` | `id`, `user_id`, `folder_id`, `name`, `kind`, `size_bytes`, `token_estimate`, `version`, `content_at`, `added_by`, plus the same ties to the disk and the trash |
| `file_versions` | `file_id` + `version` (PK, cascades), `storage`, `size_bytes`, `author_id`, `written_at`, `replaced_at`, `held_by` | What a file held before, thirty days. `held_by` is set when the file went to another member: the content stays on its former owner's disk and only they see it. |
| `library_reading`, `file_readings` (+ `file_readings_fts`) | who has their documents read; the card and text kept of each, gone with the file, with a folder closed (`folders.private`) or when turned off |
| `library_copies`, `library_labels` | what a member said of a set of identical files (which stays, or all), by the hash of their content; the items that carry Maurice's Finder tag (on hosted households since 2 January 2027) |
| `library_shares`, `library_batches`, `library_places` | whom an item is shared with; what Maurice arranged for one request, to undo it; a member's folder on their own disk |
| `attachments`, `attachment_folders` | the files attached to a conversation and still provisional; the folders made for them, and the name given to each |

The [[maurice-files|files library]]: rows are an index; the files are real folders under `<dataDir>/library/<username>/`, and the disk is what counts.

## Shared notes — sharing is *derived*, not stored

There is **no `gardens` table.** Sharing is a fact about a note:

| Table | Key columns | Notes |
|---|---|---|
| `entry_shares` | `owner_id` + `collection` + `locale` + `slug` + `member_id` (PK) | A media entry shared with a member (Carnet, 11 October 2026): one row per member it is shared with, the owner has none. The fiche stays in the owner's notes; see [[maurice-carnet]]. |
| `note_shares` | `owner_id` + `slug` + `member_id` (PK), `can_write` (on hosted households since 2 January 2027) | A note's audience = its owner plus these rows; `can_write` lets that person change it. |
| `note_trash` | `id`, `member_id`, `slug`, `locale`, `title`, `files`, `shares`, `deleted_at` (on hosted households since 2 January 2027) | A note its owner deleted, whole, for thirty days ([[maurice-shared-gardens]]). |
| `garden_settings` | `id` = audience key (sorted member ids joined with `+`), `web_theme` | A set of "[[maurice-shared-gardens|shared notes]]" (a *garden*, in the code) is the *notes with the same audience*, so there's nothing to keep in sync — the set is computed from `note_shares`. |

The *content* of a member's notes is not in SQLite at all: it is Markdown under `~/.maurice/gardens/<username>/` — the member's garden, in the code — one git repository per member. The article fiches, fragments, résonances and flashcards all live there as files, deliberately — the markdown is the single source of truth, and no table mirrors it (see [[maurice-knowledge]]).

## Personas & composer context — frozen snapshots

| Table | Key columns | Notes |
|---|---|---|
| `maurices` | `id`, `name`, `kind` (`domain` — the default, NULL reads as such — or `companion`, a reading companion; sorted once at first start for the rows that predate it, 19 September 2026), `icon` (nullable, 3 October 2026: the SF Symbol that stands for a domain, picked by the night from a short list or by the member in the editor — see [[maurice-domains]]), `hat` and `palette` (the personas' leftovers: nothing writes or reads them), `model` (nullable), `temp` (creativity), `thinking` (nullable 0/1), `tagline`, `prompt`, `context_json` (frozen spec), `tool_families` (nullable), `created_by` | A [[maurice-personas-hats|specialized Maurice]]. `context_json` is the persona's **baked-in** context. `thinking` is its reasoning choice for a model whose roster entry is `optional`: NULL leaves the provider's default, 1 asks for the phase, 0 skips it — except on Z.ai, where NULL is sent as `reasoning_effort: low` (24 September 2026): the phase cannot be turned off there and the provider's own default is a minute of reasoning a turn, so a seeded domain — every one of which carries NULL — was taking two minutes to answer on GLM-5.3-Flash. |
| `domain_briefs` | `maurice_id` + `member_id` (PK, both cascade), `text`, `updated_at`, `sources_json`, `read_until`, `model` | The **brief** of a domain (19 September 2026): `maurices` is the table of domains seen from the other side — a part of a member's life that Maurice follows — and this is the short text he keeps on it, rewritten at night from the previous one and the conversations that touched the domain since (`services/domainBriefs.ts`, see [[maurice-server]]). `sources_json` lists the conversations the last rewrite read; `read_until` is the `created_at` of the newest message it saw, and the next rewrite reads only what came after — a night with nothing new writes nothing. `model` is what wrote it — `member` when the member corrected it in the app, and the next rewrite then starts from their words. Read by the everyday Maurice's prompt (the member's own conversations only, 3 000 tokens for all of them) and by the app's domain page; see [[maurice-domains]]. |
| `domain_proposals` | `id`, `member_id` (cascade), `name`, `summary`, `conversation_ids_json`, `mail_json` (27 September 2026: the mail's thread digests it carries, paths relative to the member's garden, `mail/<locale>/<slug>.md` — `notes/…` until 14 December 2026, rewritten when the notes moved), `state ∈ {proposed, adopted, dismissed, expired, superseded}`, `presented` (0/1), `conversation_id` (nullable, set null on delete), `maurice_id` (nullable, set null on delete), `stats_json`, `created_at`, `updated_at` | A **domain proposal** (19 September 2026, P2-B): what the night's mapping found in a member's unattached conversations — the name and paragraph the night model wrote, the conversations that justify it, the numbers behind the verdict in `stats_json` (size, months active, first and last day, conversations in 90 and 365 days, imported, cohesion, `verdict` alive or lived, the model's `is_domain` and `split_hint`, `origin` mapping / split / model_split / member / merge, the night). `proposed` until the member speaks; `adopted` once `domains__adopt` made a domain of it (`maurice_id`); `dismissed` when refused — its conversations are never mapped again; `expired` after forty-two days unanswered; `superseded` when merged into or split out of another. `presented` marks the three the opening message shows; `conversation_id` is the conversation Maurice opened to carry them, the only place the tools exist (`services/domainProposals.ts`, see [[maurice-domains]]). |
| *(10 October 2026)* | `conversations.maurice_bound_by`, `conversations.maurice_bound_at`; `users.domain_proposals_seen_at` | How a conversation came to its domain when not by the member's hand or an adoption: `auto` (the night filed it; it does not vote, and the member can take it back) or `detached` (the member took it out; never filed again). When the member last opened the list of proposals — what was made since is the badge. `domain_proposals.conversation_id` is null on every proposal made since: no conversation carries them. |
| `domain_mail` | `maurice_id` (cascade), `member_id` (cascade), `path`, `added_at`; primary key (`maurice_id`, `path`) | The mail's thread digests a **domain** reads (27 September 2026): those of the proposal it was adopted from, and those the mapping later recognised as about it (`services/domainMail.ts`). Its brief reads each once, the ones added after its last rewrite, eight at most, the most recent threads first; they count as the brief's sources as `mail:<path>`, and no digest attached here is mapped again. |
| `domain_seen` | `member_id` (cascade), `kind ∈ {conversation, mail}`, `item`, `seen_at`; primary key (`member_id`, `kind`, `item`) | What the domain mapping has already examined (28 September 2026): a conversation id or a thread digest's path in the member's notes. A group is named only when enough of it is not in here; a proposal that expires takes its items out; a marker item `__backfilled__` records the one-off catch-up of a member mapped before the table existed. |
| `mail_sender_rules` | `member_id` (cascade), `address`, `days` (≥ 0), `created_at`, `updated_at`; primary key (`member_id`, `address`) | A sender set aside from the reading of a member's mail (28 September 2026): `days` of its mail still read, 0 for none. Passed to every triage as `rules`; the tool sorts what falls outside the window as bulk (`sender_rule`). |
| `mail_accounts.search_default` | column, integer, 1 by default | Whether a search that names no mailbox looks in this one (28 December 2026; home household, not on `main` yet). |
| `mail_accounts.reading_approved_at` | column, nullable | When the member said yes to reading this mailbox (28 September 2026). The reading reads only the mailboxes that have it; the yes of the numbers conversation or the card marks every mailbox there is, a mailbox added after waits for its own. Backfilled once, the day the column was added, for members whose reading was approved. |
| `mail_accounts.boxes` | column, JSON, nullable | Which of the mailboxes behind the login are read, `{ read, skip, delimiter }` (30 December 2026, [[maurice-tools]]); null for an account from before: all of them. |
| `maurice_access` | `maurice_id` + `member_id` (PK) | Which members may use a domain or companion (also how guests get the ones an admin grants them). |
| `composer_specs` | `conversation_id` + `account_id` (PK), `spec_json` | The [[maurice-composer|composer's]] context for a conversation. |

Both `context_json` and `spec_json` store the **resolved set frozen at save time** (note slugs, chapter refs) — so a context can't silently grow when an underlying note changes. A project's `context_json` is the exception: its notes are resolved again at each read, the frozen set only saying which the member chose (see [[maurice-domains]]). `composer_specs` is keyed `(conversation_id, account_id)`, a seam for *per-participant* room context later (today a room's loaded context is shared common ground — see *Gaps*).

## Projects and themes over time (25 December 2026; on hosted households since 2 January 2027)

- `project_proposals` (1 January 2027, `services/projectProposals.ts`) — changes to a project's actions sent from a terminal by its owner or by someone it is shared with: the files' texts, the fingerprints they were made from, a word, and what became of it. One waits at a time from each person; it goes when its author leaves the project. `projects.dev_proposal` names the one its owner is trying.
- `projects` — `member_id`, `name`, `goal`, `instructions`, `context_json` (composer items), `state` (`proposed`, `active`, `done`, `dismissed`), `ended_at`, `folder_id` (its folder in the library, or null), `gather_json` (the kinds of document looked for, and what was left aside), `produced_id` (the folder its actions write files in), `actions_everywhere` (its actions usable in every conversation alone with Maurice). `dev_until` (its owner's turns run its files as they are until then). `project_versions` — what the owner published: `number`, `hash`, `note`, `name`, `goal`, `instructions`, `actions_json` (each action with the text of its files); the last twenty, and those someone still goes by. `project_schedules` — when an action runs by itself: `action_id` (its folder), `every`, `days`, `at`, `is_on`, `next_at`, and how it went last (`last_at`, `last_ok`, `last_said`). `project_requests` — what a member has Maurice asked again by itself: `member_id`, `text`, `every`, `days`, `at`, `is_on`, `next_at`, how it went last, `conversation_id` and how many answers it holds (`runs`), `answered_at` (makes it unread), `paused`. What a project's actions keep is in no table here but in a database of its own, `<app dir>/projects/<member>/<project>.db` ([[maurice-files]]). `project_conversations` files a member's conversation in one project at most. `project_members` — the people a project is shared with, its owner not among them: `state` (`invited`, `in`), the `version` they accepted and their own `actions_everywhere`; two triggers end it with the share of the project's folder (`library_shares`), and take their conversations out of the project. `project_changes` — who had which action keep or write something, and when. `project_writers` — everyone who ever did, those who left included; whose each row is, in a file beside the project's database. `project_tools` — the functions its owner switched on for its actions, with what each said of itself then; `project_tool_uses` — what those functions changed, the last 500. Each member's own part of a project's data is `<project>~own.db`, in that member's folder.
- `theme_nodes` — the groups of the themes-over-time view: a theme, or a sub-theme under its `parent_id`; `ended_at` when a later look no longer finds it. `theme_places` — which node each item (conversation, mail thread, article, book) belongs to, its date, and its place on the common map. `theme_runs` — one row per look: when, how much moved, when the next is due, and what Maurice said of it (`told_at`, `told_json`).
- No vector is stored in these tables, and all of them leave with the member's export and erasure.

## Models

| Table | Key columns | Notes |
|---|---|---|
| `ancillary_models` | `invocation` (PK), `model_id`, `updated_at` | A pin: this ancillary function (conversation summary, flashcards, a tool's classifier…) runs on that model. No row means the household's `ancillary_model`, itself backfilled from `default_model`. Read by the server and, read-only, by the Python tools. See [[maurice-server]]. |
| `ancillary_advised` | `invocation` (PK), `at` | Which invocations were ever offered their pin on this household (19 September 2026). The seed runs once and the refresh revises only pins that exist, so a function added to the catalogue afterwards had none; at start, an invocation with no row and no pin is pinned to its advice and marked, a pin the admin deleted keeps its row and is never re-created. See [[maurice-server]]. |
| `models` | `id`, `name`, `tier ∈ {cloud,local}`, `vendor`, `provider ∈ {anthropic,openai,mistral,zai,scaleway,lyceum,inference-coop,ollama}`, `ctx` (k tokens), `ram` (local), `discovered`, `vision`, `thinking ∈ {none,optional,always}`, `sort` | Cloud roster is seeded once per provider (Anthropic, OpenAI/Mistral, Z.ai, Scaleway, Lyceum); local models are discovered from Ollama's `/api/tags`. `ctx` is what the [[maurice-server|engine]] bounds the conversation by, and the admin can correct it. `vision` gates whether images are sent to an OpenAI-style model. `thinking` (18 September 2026) is what the roster knows about a model's reasoning phase: `none` it has none, `optional` it has one and the request can turn it on or off, `always` it has one and no switch is known — the persona editor offers its choice only on `optional`, and the admin can correct the value per model. Seeded on a generation counter (`thinking_seeded`) like `vision`; Ollama fills it at discovery from the `thinking` capability `/api/show` reports. Prices are *not* here: they live in `pricing.ts`, a hand-copied sheet, and the two are the roster's metadata split by whether an admin should be able to change it (yes for a window or a capability, no for a list price). |
| `user_model_access` | `user_id` + `model_id` (PK) | Models granted to one member alone (the console's grid), admin or not, on top of the household's default and its offer. Until 22 November 2026 it was a standard member's whole list, and admins were computed-all. |
| `household_offered_models` | `model_id` (PK) | The models the admin offers to every member beside the default (22 November 2026). The default has no row. |

`households.default_tool_families`, `maurices.tool_families`, and `conversations.tool_families` together encode the resolution order **conversation → persona → household default → tier default** (all tools for cloud, none for local) — so small local models aren't drowned in 100+ tools.

## Bridge to the tools

| Table | Key columns | Notes |
|---|---|---|
| `calibre_libraries` | `id`, `account_id`, `label`, `library_root`, `is_default` | One global Calibre library, configurable from the admin dashboard; the Python Calibre tools and the data-api read this table *in `maurice.db`* — a concrete example of a tool sharing the chat engine's DB. |

## The mail header store — one file per member, beside `maurice.db`

`<app dir>/mail/<member id>.db` (26 September 2026, lot 1 of the mail import;
[[maurice-tools]] has the walk). Written by the `email` tool only, never by
the server: `jobs` (an import as an object — state, counts, bytes, seconds,
last error), `cursors` (`uidvalidity`, `highest_uid_done` per account and
folder), `messages` keyed by a folder-independent identity (`gm:` X-GM-MSGID,
`oid:` EMAILID, `fp:` / `fp2:` fingerprints) with from, to, cc, date,
message-id, list-id, references, list-unsubscribe and precedence in clear and
indexed and the **subject sealed** under the same household key and envelope
as `mail_accounts.secret`, and `locations` (account, folder, uidvalidity, uid
→ message). No body is ever stored. About 1 kB per message.

Lot 2 (the same day) adds three things, all written by the tool: a `triage`
table (`message`, `kind` ∈ `bulk`/`correspondence`/`other`, `reason`,
`computed_at` — recomputable, the verdict of the headers alone), a one-row
`calibration` table (`sampled`, `complete`, `bytes`, `tokens`,
`preview_tokens`, `tokenizer`, `computed_at` — the bytes → tokens ratio
measured on a hundred bodies, nothing of the bodies), and `messages.gone_at`
(a guarded `ALTER`), set by the weekly reconciliation on a message left with
no location and cleared when the walk meets it again. `jobs.kind` is now
`headers` or `reconcile`, one running per store at a time — and, since the
evening (lot 3), `reading`: one row per member holding the member's word,
`approved` or `declined` (two states added to the job's), `budget_eur` NULL
by decision (no ceiling per job), the window in `cursor` as `{"years": N}`,
re-marked on a second word rather than duplicated; lot 4 takes it
through `running` to `done` (or `paused`, with work left) and spends under
its id. Lot 4 (the same night) adds `readings` — one row per message the
passes touched: `light` ∈ `keep`/`skip` with `light_reason`, and for the
kept ones `reading_sealed`, the model's structured reading as JSON **sealed
under the household key** like the subject (derived from the body, never
the body, and not in clear on the disk either), with the tokens each pass
spent — and `capacity`, a row per run of the passes (`job`, `messages`,
`seconds`, `measured_at`), from which the estimate takes its nights once a
run of a hundred messages or more exists. Lot 5 (the night after) adds
`artefacts` — what the documents pass wrote in the member's garden (the fiches in
`people/`, the digests and their hub in `mail/` since 14 December 2026), keyed on the
*source* (`kind` ∈ `person`/`thread`/`hub`, `key` = the address, the thread
root, `hub`), with the note's `slug`, `locale`, `title`, the message ids it
was written from (`sources`), `written_at`, and `deleted_at`, set the first
time the note is found missing from the member's garden and never cleared by
the pass: a thrown-away note stays thrown away. The notes' side of the same
thing is the note's frontmatter: `meta.origin: mail`, `meta.kind`,
`meta.key`, `meta.sources`, `meta.opened: false`, `meta.author: maurice`. The server keeps nothing
of the job in `maurice.db`: the night's own memory — last run, last
reconciliation and the conversation opened per member — is
`<app dir>/mail-nightly.json`, and `mail_conversations` (above) holds only
the link to that conversation and a mirror of the word.

## The data-api's databases

Under `~/.maurice/data/` (`MAURICE_DATA_DIR`):

| File | Holds |
|---|---|
| `life.db` | Book **highlights** and article **highlights** (with the view their offsets belong to — full text or summary), **reading positions** and bookmarks per member, what each member **put away from their list** (`shelf_archive`, one row per member and shelf id, since 9 October 2026), and the **days of reading** (`reading_days`, since 25 December 2026, at the developer's home first: one row per member, book and UTC day — the chapter the day began at, the one it stopped at, the position, the first and last time — because a reading position is overwritten and cannot tell a book read over weeks from one opened once; written by SQL triggers on `reading_progress`, so the reader and the calibre tool both count; pausing is not reading, forgetting a book forgets its days). It was `akita.db` — the prototype's name — until 2026-09-13: the server renames the file on its first start after the change (`getLifeDbPath()`), and Python tools look for the new name and fall back to the old, never renaming. Until that day it was **not in the nightly backup**, which only snapshotted `maurice.db`; `scripts/backup-db.sh` now takes both. |

Plus the corpus's vector store (see [[maurice-knowledge]]) and, elsewhere, the Calibre library itself.

### Book artifacts are keyed by uuid, and live outside the library

The chapters Maurice extracts from an EPUB and the summaries he writes for them
are *his* state, not Calibre's. They were nonetheless written inside the Calibre
library, in the book's own directory, and found again by `books.path` — which
holds only as long as nothing else touches the library. Calibre rewrites `path`
on every title or author edit, renaming the directory on disk, and every
extracted chapter silently stops being found. Latent at home, where the library
is only ever edited by hand; routine on a hosted library, where the whole point
of serving it over the web is that people edit metadata there.

Since 22 September 2026 they live under the data dir instead, keyed by
`books.uuid` — the one identifier Calibre never rewrites:

```
~/.maurice/data/calibre/artifacts/<uuid>-<title>/chapters/
                                                /chapter_summaries/
```

The title is decoration, not identity: it is in the path because corpus reads a
chunk's `book_title` off its directory name (`extract_from_path` is corpus's
only metadata source, and `book_title` is the filter `search_in_book` takes),
and it is never renamed afterwards — a stale label costs a slightly wrong
heading, a rename costs a full reindex of the book. Lookup matches on the uuid
prefix, so a stale label is still found. A side benefit: that segment carries
the real title, accents and all, where Calibre's directory name is its own
transliterated version of it.

Two implementations have to agree byte for byte, since the Python tools write
what the Bun server reads: `server/data-api/services/calibreArtifacts.ts` and
`maurice-tools/calibre/artifacts.py`.

A library that predates the change keeps its artifacts where they are — reads
*and* writes, so a half-summarized book is never split across the two layouts —
until `bun run server/scripts/migrate-calibre-artifacts.ts --apply` moves them.
A library with no `books.uuid` column (hand-built, or very old) has nothing
stable to key on and stays on the old layout for good. Because corpus indexes by
absolute path, migrating makes every chapter look new to it: point `corpus.yaml`
at the new root and reindex, once.

## Ships vs. exists

Identity, auth, conversations, messages, files, notes sharing, personas, reports, and models are **core and ship**. `spend_ledger` exists and is written unconditionally; nothing reads it unless a cap is set, so on a household paying its own provider it is inert. `calibre_libraries` and the data-api databases back the [[maurice-tools|tools]] and [[maurice-carnet|Carnet]]; chat + notes ship first.

## Gaps & notes

- **Deleting a member is a walk, not a cascade (3 October 2026).** The cascades of `maurice.db` never covered everything: `messages.author_id` (no action — it blocked the delete of anyone who had written in someone else's room), `mail_conversations.member_id`, `spend_ledger.user_id`, `garden_settings.id` and `reports.target_id` carry a member id without one, and nothing outside `maurice.db` cascades at all. `purgeMauriceDb` and `purgeDataDb` (`services/memberErase.ts`) take a database as an argument and assume nothing about its schema beyond what they find, so the same two functions rewrite an old snapshot. The ledger keeps its amounts; on an account's deletion `user_id` is emptied.
- **Single household per server.** "Multiple households" is multiple servers (foyer switcher; one launchd agent per household at home), not multiple `households` rows. There is no cross-server schema; coordination is the app's job.
- **Room context is shared, not per-participant.** `composer_specs` is keyed per account, anticipating private per-participant room context (the shared-rooms idea), but today everyone in a room shares the loaded context as common ground.
- **The ledger knows the member (19 September 2026).** `spend_ledger` carries `user_id` (indexed with `at`), written by `recordSpend` with the member whose turn it was — in a room, the sender of the message Maurice answered; rows from before stay null and count only in household sums. Two new columns hold the caps: `households.spend_cap_daily_usd REAL` and `users.spend_cap_daily_usd REAL` (null = no cap of its own); the latter is added before the guest-role rebuild of `users` and listed in both of its column lists — which is how it came out that `everyday_model` and `experimental_tools` had been left out of those lists and were dropped on any database old enough to be rebuilt; both are carried across now, and a test boots the schema over a hand-made pre-guest database to prove it. Precedence: instance (env) ≥ household ≥ member, the tightest wins; the first two are summed over the household, the third over the member. Routes: `GET /api/me/usage`, `GET /api/admin/usage`.
- **The household's budget (28 October 2026).** `households.budget_monthly_eur REAL` (null = no budget): a monthly budget for the whole household, counted over the calendar month on every ledger row (`spentMonthUsd()`), a verdict layer. `households.ring_cap_eur` / `ring_full_eur REAL`: the operator's total allowance last seen and what was left of it then — the "full" a prepaid balance's ring counts from, moved when a top-up moves the allowance. `GET /api/me/budget` reports the emptier of the two as a fraction left. `users.budget_share_pct`, added and dropped the same day (shares per member), is left unread where it exists. See [[maurice-server]], *The spending fuse*.
- **The ledger has a spender that is not a member (19 September 2026).** `user_id = 'system'` marks what Maurice spends on nobody's turn — the domain briefs at night, later the mapping. It is not a row in `users`, deliberately: the column has no foreign key, and the night is the household's cost, not anyone's. Its own cap is `households.spend_cap_system_daily_usd`; a member's cap never touches it and it never touches a member's. Still not in the ledger: the ancillary calls made *on a member's behalf* — conversation and article summaries, flashcards, signals — which cost money and are charged to nobody.
- **The ledger counts money, not tokens.** A turn whose model has no price on file records nothing at all, because `pricing.ts` prices an unknown model at `null` rather than zero. That is right for a meter and a hole in a fuse, which is why the fuse refuses such a model outright instead of trusting the ledger — see [[maurice-server]]. It does mean the ledger under-reports on any instance that has used an unpriced model.
- **Migrations are hand-rolled.** `db.ts` is append-only guarded `ALTER`s and idempotent backfills (the guest-role table rebuild, the model-id remap, the `garden` tool-family sub-split, the GLM window correction). Robust, but there's no schema-version table — correctness rests on each block being idempotent.
- **Test isolation is by environment.** The data-api services bind their database path at import time; the test suites set `MAURICE_DATA_DIR` for exactly that moment. A module that imports one of them eagerly can bind the real database first — it happened once, and the fix was a lazy import.

See [[maurice-server]] for how these tables are read and written, and [[maurice-architecture]] for where the database sits.
