---
title: Shared notes
date: '2027-01-02'
flags: []
locale: en
description: Per-note sharing, from which each audience's shared notes are derived —
  collaborative note spaces with their own web theme.
tags:
- maurice
- documentation
- feature
- gardens
- sharing
icon: sprout
parent: maurice-docs
---

# Shared notes

Sharing in Maurice is a fact about a **note**, not a folder you put things in. From those per-note facts, each audience's set of notes is **derived** — what the interface lists under *Notes*: *My notes*, then one entry per group of people you share notes with (*You & Livia / notes*). In the code each such set is a *garden*. The service is `server/src/services/gardens.ts` (routes in `server/src/routes/gardens.ts`); the storage is two tiny tables (see [[maurice-data-model]]).

## The model: sharing is per-note, the sets are derived

A note's **audience** is its owner plus whoever it's shared with (`noteAudience()` = owner + `note_shares` rows). Each audience has a stable **key** — the member ids sorted and joined (`audienceKey()`). A set of shared notes is then simply *the notes with the same audience key*:

- Your own notes are `audienceKey([you])` — notes shared with no one.
- The notes you share with Livia are `audienceKey([you, livia])`, or `[you, a-child]`, etc. — the set exists the moment a note carries that audience, and needs no `gardens` table to stay in sync (`gardensFor(memberId)` groups a member's notes by audience key on the fly).

This is the same logic the [[maurice|shared-rooms]] thinking pointed at, but for notes: shared notes are a *web of overlapping audiences*, not a bulletin board.

## Verbs

The routes are small and human:

- `GET /api/v1/gardens` — the sets of notes you belong to (your own + every shared one you're in).
- `GET /api/v1/gardens/note/:owner/:slug/access` — who can see a note.
- `POST …/share` — add a member to a note's audience (`addShare`).
- `POST …/leave` — remove *yourself* from a note's audience (`removeSelf`) — you can leave shared notes, you don't delete others' access.
- `POST …/unshare` — the **owner** takes someone out of a note's audience (`removeShare`, 28 November 2026); a member who was brought in cannot remove another.

**A share ends with its note** (28 November 2026). A share is of a note, not of a name: when the note goes — deleted in the app, by the notes tool, by a git push — its audience goes with it (`dropShares`; noticed at the deletion, at the next access and whenever the gardens are listed), and a note that later takes the same name starts with nobody. A garden that cannot be read at a given moment closes its shares for that moment and forgets none. Checked by `server/test/note-shares-lifecycle.test.ts`.
- `PATCH /api/v1/gardens/:id` — set the shared notes' **web theme** (`setGardenTheme` → `garden_settings.web_theme`, keyed by audience).

In the app, the sidebar's *Notes* section lists your own notes and every set you share; a set's page shows its members and the share/leave controls per note. Its entries come newest-edit first (the server sorts on each file's mtime) and a sort menu offers **Title** as well (and **Kind** in the versions that still list fiches there); the default is named in the menu, so getting back to it is never a guess. Sharing a note with someone moves it among the notes you keep together; the note's page says where it is (*in the notes you keep with Livia*, *in your own notes*). 

**In the side column** (29 December 2026; in `main` since 2 January 2027, not on hosted households yet): a set is named by its people, without the member — *My notes*, *With Livia*, *With Livia and Noor*, *With Livia, Noor and 2 others* past three, *The whole house* — with their pictures after the name. A set is one line: a note glyph, its name and how many notes it holds. It opens a **list in the column's own place** (30 December 2026; `NotesColumn.swift`): a way back, a search on titles, the notes, a **+**, and a ••• menu with the order, the web theme, the way to the browser and the trash. The conversation's pane does not change with it, and notes open there one after another; on a phone, closing a note goes back to the list, unless Maurice was written to meanwhile. The page that used to fill the main pane is gone from this version. The member's own line is called *All my notes* and lists every note they own, those they share among them (marked), which are in the set of their readers too; the server's sets have not changed. The same list opens on a project's notes ([[maurice-domains]]), and a long press on a note of one's own files it in a project. The **+** opens a blank page (a title, a text, saved into the member's own garden and read by the set's people from the start). `POST /api/v1/gardens/notes` writes it through the garden tool (`services/noteKeeper.ts`, shared with a document's *keep in my notes*); everyone named is checked before anything is written. `GET /api/v1/gardens` says `can_write`, and without it the app shows no +. Tapping a note opens it in the app (a fiche or a card still opens in the browser); who reads it is behind the person button on its line, or a long press.

**A note read, shared and changed in the app** (29 December 2026; in `main` since 2 January 2027, not on hosted households yet). `GET /api/v1/gardens/note/:owner/:slug` gives its audience the text, a `version` (a hash of the file) and `can_write`; a note behind a password is refused (403 `encrypted`) and opens in the browser, which asks for it. `PUT` on the same address takes `title`, `text` and the `base` version it started from, writes through the garden tool as the owner, and answers 409 `stale` with the note as it has become when it moved in between: the app then asks which version to keep. The text is written as Markdown; an unsaved change is kept while the app stays open. `[[links]]` between notes are followed inside the app.

**Reading or writing** (same day). `note_shares.can_write` says, for each person, whether they may change the note too; a new share reads. The owner chooses it in the share sheet (*Can read* / *Can edit*), or for everyone at once on the + page. Writing gives neither the sharing of the note nor its deletion, and it goes with the share. It is asked at every save. Checked by `server/test/note-by-hand.test.ts`.

**Deleting** (same day). `DELETE` on the note's address, for its owner only (someone it is shared with leaves it instead): the garden tool takes the file, its picture, its fragments and its entry in the search index; then its audience goes, and the lines of other notes that held nothing but a link to it. The app asks first, and says when others were reading it. A deleted note waits in the trash.

**A note beside the conversation** (30 December 2026; in `main` since 2 January 2027, not on hosted households yet; `services/conversationNotes.ts`, `routes/conversationNotes.ts`). A note opens next to the thread, in the panel documents use, and as a sheet on an iPhone; *Enlarge* gives the full page (iPad, Mac). Opened from the list it stands beside a blank page, and reading it creates nothing: the first request starts the conversation. A conversation is about one note at a time (`conversation_notes`: `PUT`/`DELETE /api/conversations/:id/note`), only while the member holds it alone and may write in that note; the right is asked again at every turn. Maurice is then given its current text at the end of the messages and one tool, `edit_note` (exact passages, or the whole text); `garden__update_note` aimed at that note is refused. A note its owner alone reads is changed at once. In one that others read, a change is only **proposed**: the member accepts or refuses, and asking again reworks the proposal. Each change keeps the text before and after (`conversation_note_changes`, the last twenty of a conversation), so it can be undone while the note still reads as the change left it (`POST …/note/changes/:id/undo|accept|refuse`, 409 `outdated` otherwise). A note whose owner has not agreed to the turn's provider is not shown to the model. Deleting a note deletes these texts. `GET /api/v1/gardens` says `beside: true` when the server knows this; with an older one the note fills the pane. **Gaps**: tried with a scripted model on iPhone and iPad simulators, on the Mac only built; not in the Android and desktop apps; a change marks whole paragraphs or list items, not words.

**The trash** (same day). A deleted note is kept thirty days (`services/noteTrash.ts`, table `note_trash`): the note, its picture, its fragments and who read it, in `maurice.db` and not in the garden, which is versioned, cloned and published. Deletions from the app, from the site and by Maurice go through it; a note removed by a git push or on the disk does not. `GET /api/v1/gardens/trash` lists it, `POST …/trash/:id/restore` brings a note back where it was, with its readers (beside the note that took its name since, as `<name>-2`), `DELETE …/trash[/:id]` lets go for good; the server purges every six hours. The index lines removed from other notes do not come back. In the app it opens from the bin beside the sort menu of *My notes*, shown when it holds something. A versioned garden still has the note in its history after that.

**Notes only** (same day). A set's page in the app lists notes, and the door to the notes drawn from the mail; the articles, books and people `GET /api/v1/gardens` also returns are left to Carnet.

**Maurice may change it too, for someone who may** (same day). In a conversation a member holds alone, `garden__list_notes` adds `shared_with_you`: the notes others let them edit, never the ones they may only read. `get_note` and `update_note` take the `owner` given there, and work in the owner's garden: the title and the body only, not the flags, the tags or the picture. A room, a guest and an MCP client from outside are refused; the server says the conversation is held alone (`noteCallInput`), the model cannot. The text of such a note reaches the provider of the member who asks. Once others write in a note, its body is replaced only from its current `version`, for its owner as well: otherwise the tool writes nothing and hands back the text as it is. Checked by `tools/garden/tests/test_shared_notes.py`.

The Android and desktop app has the same *Notes* section, a set's page (search, web theme, sort, *to review*) and a note's access (share, leave), on Android since Maurice 0.5.13 on Obtainium (12 November 2026); the Play build and the desktop get it with their next release.

## On the web

One engine serves every member's site at `/g/<member>/` (see [[maurice-web-garden]]): the server names the member, the base path and the owner's theme in headers on each request, and the engine reads the member's notes from disk. A member reading a note shared with them sees it inside the owner's site, in the owner's theme. Beside that note, what they may fetch from the owner's garden is a closed list decided on the path alone (`server/src/services/enginePaths.ts`, 28 November 2026): the engine's own files and the pictures the page shows — never another page, a listing or the search index, whatever the request says of itself. A request that names no garden is answered from the caller's own, so nothing reaches the engine without saying whose garden it is (`server/test/garden-gate.test.ts`).

## Ships vs. exists

Per-note sharing and the derived shared notes are part of the **core** server (they ship with the notes). They don't depend on the experimental [[maurice-tools|tools]].

## Gaps & notes

- **Shared notes' own theme is stored, not used.** `PATCH /api/v1/gardens/:id` writes a `web_theme` per audience, but a page is rendered in its owner's theme (the one the owner picks in the app for their own site); nothing renders a shared audience in the theme set for it.
- **Only the owner widens a note's audience** (29 November 2026). Until then anyone the note was shared with could bring in another member; `POST …/share` now answers 403 `not_owner` to anyone but the owner. The apps still show the control to a member who is not the owner, where it will be refused, until they are updated.
- **Who changed a note is not shown.** A change Maurice makes for someone else is committed in the owner's garden with their name (`(by <username>)`), one made by hand in the app without it, and the app has no screen for a note's earlier versions. In `main`, a share still only reads.
- **"Earned by presence" is aspirational.** The richer idea that you join shared notes by *participating* in a conversation that loads them (from the shared-rooms thinking) isn't implemented; today access is an explicit `share`.
