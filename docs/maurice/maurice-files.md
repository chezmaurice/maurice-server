---
title: The files library
date: '2026-12-30'
flags: []
locale: en
description: Per-member folders and files, real folders on the disk — shared with
  the household, with former versions and a trash, and tidied by Maurice on request.
tags:
- maurice
- documentation
- feature
- files
icon: folder
parent: maurice-docs
---

# The files library

A per-member library of folders and files: kept as real folders on the disk, shared with members of the household, read and tidied by Maurice when asked, and handed to him as context. The interface contract is `docs/files.md` in the server's repository; the rules live in `server/src/services/files.ts`, the disk in `libraryDisk.ts`, the routes in `server/src/routes/files.ts`.

## Real folders, an index beside them

A member's library is a tree of plain folders and files under the names they see: `<dataDir>/library/<username>/`. **The disk is what counts**; the database ([[maurice-data-model]]) indexes it and holds what a disk cannot say — shares, former contents, authors. Whoever leaves Maurice has their files, in their folders, under their names; the member archive carries the same tree under `files/`.

- `.maurice/` in that folder holds the trash, the former contents and the owner's id. When it is missing, the disk is taken for unplugged: nothing is written (`503 library_unavailable`) and nothing is concluded deleted.
- An item moved or renamed by hand stays the same item (told by its inode and birth time), with its shares and its past. One that is gone is marked missing, and dropped from the index after thirty days.
- A code repository or a program's package is one folder, moved as it is and never opened.
- The machine's operator can give a member a **place of their own disk**, open in the Finder (`server/scripts/files-place.ts`, server stopped). That folder is watched, its quota is the room on the disk, it is not in the household's archive, and erasing the member leaves their documents there. This exists on a household run on one's own machine; on a hosted one the files are on the server and reached through the app.
- Files kept before 22 December 2026 (`{dataDir}/files/{id}{ext}`) are moved to their place, under their names, when the server starts.

Each member has a **5 GB quota**, applied (`413 quota_exceeded`); former contents and the trash give way first, never a current file.

## Shared with the household

An owner shares a folder — with all it holds, now and later — or one file with members of the household. With a **guest**, only when the two may reach each other ([[maurice-households-rooms]]): the guest sees what is shared and nothing else of the library, and when the contact ends, or the guest is removed, the shares between the two end for good. The app's sharing sheet marks a guest as one. Whoever it is shared with reads, adds, replaces, renames and moves inside it. What is put in a shared folder belongs to the folder's owner from then on, counts in their quota, and stays when its author leaves. The owner deletes anything; another member, a file they added. A share ends when either side ends it. **Shares do not cross households**: two people who each have their own Maurice share files in a household where both have an account, as a member or as a guest.

Replacing a file keeps the former content as a version, restorable for thirty days. Deleting sends to the trash, for thirty days. A folder moved into another member's becomes theirs as it stands: what was in its trash, and what its files held before, stay with whoever moved it (`file_versions.held_by`).

## Maurice's hands in it

In a conversation held alone with him, once there is something in the library, Maurice has five tools (`services/fileTools.ts`): `browse_files`, `read_file` (text, PDF, Word, Excel, PowerPoint, OpenDocument, and scans and photos, page by page through a model that reads images), `show_file` (hands files over as a card that opens them), `duplicate_files` (same byte for byte) and `arrange_files` (make folders, move, rename, send empty folders to the trash). He **deletes no file**, says how he means to arrange things and waits for the yes, and a move that would let more people see an item is refused until asked for by name. All he arranged for one request is undone in one go, for thirty days, by asking him or from the app. What another member shares is read by him only when that member agreed to the model's provider; otherwise he is told something is withheld, not what.

A turn that works in the files has fourteen tool rounds instead of six, and what he arranged is told to the turns that follow. Tried on 22 December 2026 with the hosted default (DeepSeek V4.1 Flash) on invented papers: filing and undoing held in every run of the last series, reading amounts did in most — an unpaid invoice was overlooked in one run out of four.

## A project's folder

*Home only, since 26 December 2026* (`services/projectFiles.ts`). A project ([[maurice-domains|projects]]) can have a folder: a real one, at the top of the member's library, that bears its name and is shared like any other. *Find the documents to put there*, on the project's page, asks for kinds of document (or takes all those accounts are made of) and lists what Maurice has read of those kinds outside it. A folder at least four fifths of whose read documents belong comes as one, to be moved as it is, with what else it holds and how much of it is not read; elsewhere documents come one by one. Spare copies come unticked. What the member ticks is moved and can be undone in one go; what they left aside is remembered. Said in a conversation ("put all the accounts in the Accounting project"), Maurice gets the same list (`gather_for_project`), proposes it, and moves on the member's yes with `arrange_files`. Tried on 26 December 2026 with the home's default model (DeepSeek V4.1 Flash) on invented papers: proposed first, moved whole and kept to the exception made, four times out of four.

It goes by the cards of what was read, so nothing is sent anywhere, and a document not read, or filed under the wrong kind, is missed. Folders closed to Maurice, attachments and other projects' folders are left out, and never carried along. New documents are not filed there by themselves. Deleting a project leaves its folder.

**What it teaches Maurice to do: its actions** (26 December 2026, home only; `services/actions`, contract in `docs/actions.md`). An action is a folder under `Actions/` in the project's folder: `ACTION.md` (its name, when to use it, the instructions in words), `action.js` (the program), `input.json` (what it is to be given, filled by Maurice from the conversation) and `view.html` (how it is shown). It is not part of Maurice and is written against that contract alone — by hand, or by OpenCode in a closed workshop on the owner's Mac, from what an accountant says in plain language. In a conversation of the project held alone with Maurice each one is a tool of his. The program is interpreted by QuickJS in a process of its own, with no disk, network or clock beyond the date, for 30 seconds at most; it may list the project's files and read them, with the member's rights, write files in one folder the project keeps for them, and use the project's database — and nothing else. What it says goes to the model as a third party's words; the figures go straight to the view.

The view is an MCP App (`io.modelcontextprotocol/ui`) made of Maurice's components — a key figure, a table with boxes to tick, a chart (bars, a line, a ring; Chart.js), a form, a document to open — or of a drawing of its own with D3, in a sandboxed frame that reaches no address, WebRTC taken out. It may ask the app to open a link (`ui/open-link`): the app shows the whole address, asks, and opens it in the browser; a yes can be kept for a site in that project, counts only just after a press, and is taken back from the project's menu. An answer keeps the view it was made with, so that it reads the same later. The first action, *Sommes-nous à jour*, says how far the statements go, which movements have no document and which invoices no payment is seen for. The files of `Actions/`, and those the actions write, are not read as documents.

**Screens** (30 December 2026, home only). An action whose `ACTION.md` says `screen: <title>` is a screen of its project: listed under the project's name in the side column, with up to three badges of its own, and shown in the whole of the main pane when pressed. It is run at each opening with nothing given to it (`GET /api/projects/:id/screens`, `POST …/screens/:slug`), its view is held as any other, and nothing of it is in the app or the server: adding one is adding files to the project. The last badges are kept in memory, per person, and worked out again once the program, the project's database or the day has changed; a file added to the folder is only seen at the next run. The table component gained a second line of text, a search field, sorting by column, and boxes to tick with buttons that act on the ticked rows. On a phone the columns' titles are not shown, so sorting is not offered there.

**What runs is a published version** (28 December 2026; `services/projectVersions.ts`). The owner publishes the project whole from its page: every action with the full text of its files, and the project's name, goal and instructions, kept under a number (`project_versions`). That is what runs, for the owner as for the others; a file changed or added since waits for the next version, listed on the page with what it holds. An action whose folder is taken away stops at once, for everyone. Publishing says yes to a hash of the whole: if it changed since it was shown, nothing is published and it is shown again. Maurice cannot publish, accept or turn on development, and is told only how many actions wait; nor does he put anything in `Actions/`, rename or take out of it, or undo a move there, whatever a document told him — only the member's own hand does, in the app or on the disk. A folder that already has an `Actions/` in it becomes a project's only by that hand too.

*Gaps:* no history of the actions' own programs, no screen for the database and its copies, no use at night or in a room; the Android, Windows and Linux apps show Maurice's words without the view; whoever can write in the project's folder can change what its actions do, within those limits.

## The same file twice

*Home only, since 26 December 2026* (`services/copies.ts`, `/api/files/copies`). Files that are the same byte for byte are compared on the machine, and *Spare copies*, in the library's screen, shows each set with the one proposed to stay and those that may go, and the folders that hold nothing but copies. The member unticks, keeps another one, or keeps them all, and sends the rest to the trash, thirty days. Each file opens in Quick Look from there, and on the very Mac that holds the library, *Show in Finder* selects it. Before anything goes, it is read again with the one that stays. Nothing goes by itself, and Maurice still deletes no file. A file whose name bears another number than the one kept (`28.pdf` with the content of `27.pdf`) is set apart under *To check*, unticked and without a tag: the document it should hold may be missing. Folders closed to him, attachments, and files that a project, a recent conversation or somebody else relies on are not proposed.

In a library kept in a folder of the member's own Mac, the spare ones also carry an orange Finder tag, "Spare copy" in the member's language, taken off as soon as it no longer holds: the last one left is never tagged, as long as the server runs. Not done: tags on Linux (KDE's Dolphin has its own), and near-identical documents, such as the same letter scanned twice.

## Read once, to be found by what they are

**Off until the member turns it on** (the library's screen, *Maurice reads your documents*; `library_reading`). Each document is then read once by a light model — `file_reading`, Gemma 4 26B on Scaleway — which writes its card: type (from a fixed list, so two invoices always bear the same word), title, a line about it, parties, date, the period it covers, words to look for it by (`services/documents/reading.ts`, table `file_readings` with a full-text index). `browse_files` answers from the names and from those cards and texts, so "give me the articles of association" finds `scan0042.pdf`; when it lists a folder, each document read shows its type, title, date and period after its name, so a sorting is proposed without opening them one by one (at home only for now). New and changed documents follow within a minute or so; a moved one is not read again. A scan gives its first three pages to the card and the rest when it is opened, up to forty. At most 500 documents a day per member, under their caps; `MAURICE_FILES_READ_A_DAY` in the server's environment sets another figure. Turning it off forgets everything kept. When the way cards are written changes, they are written anew from the text kept, without reading the documents again.

**No accounting in the platform** (28 December 2026). Maurice tells an invoice from a statement, dates it and gives its text; what the figures in it are, and what to do with them, is written in a project's own actions. The pass that drew and checked the figures of invoices, tried at home and never shown in the app, was taken out for that reason.

**A folder closed to Maurice** (`folders.private`, its owner's choice): he knows the names in it, at any depth, and reads nothing there, asked or not; what was kept is forgotten, and he does not move anything out of it. The rule holds for everyone the folder is shared with, for a file shared by itself out of it, and for what is attached to a chat: a closed folder is not offered there, attaching the folder above does not open it, and one closed after being attached is left out from the next turn, Maurice being told how many files are withheld. In the same way, what a member wrote in someone's file goes to a provider only if they agreed to it, whoever asks.

Files are parsed in a process of their own (`services/documents/extract.ts`), with limits on size and time. What another member added is read only if they agreed to the provider too.

Tried on 22 December 2026 on six invented documents with mute names: all six rightly told, in five seconds; asked for in a conversation, the right one was handed over each time.

## Attaching to a chat

A file becomes context through the [[maurice-composer|composer]]: pick a document in a chat and it is uploaded to the library *and* attached. **Text files** become text in the system context; **PDFs and images** become content blocks on the user turn, so Maurice sees the document itself.

**Kept apart from the library** (25 December 2026, `services/attachments.ts`; tables `attachments`, `attachment_folders`): what is attached goes into one folder, "Attachments" in the member's language, with a folder per conversation. That folder bears the conversation's title and follows it when it changes, unless the member renamed the folder themselves; it appears with the first document and goes with the last. A document used in two conversations stays in the first one's folder, not copied.

These documents are provisional. After thirty days without a message in the conversation, or within the hour when it is deleted, they go to the trash, where they stay thirty more — unless another active conversation, a project, a theme or a share uses them. **Taking a document out of that folder, in the app or in the Finder, keeps it**; so does bringing it back from the trash. What the member put there themselves is never thrown away, and Maurice leaves the folder out of a tidying unless asked.

## Ships vs. exists

Folders, uploads, quota and attaching ship in every app. Attachments kept apart run at home only for now; there, Apple builds from 79 on are recognised without a change, older ones still attach at the top of the library, and the *Keep* action comes with build 84 (internal TestFlight). Sharing, versions, the trash and Maurice's tools are in the server from 22 December 2026; the Apple screens that show them, the reading switch and the card included (`LibraryView.swift`), are on TestFlight for internal testers, not on the App Store. Android, Windows and Linux do not have them yet: there, Maurice can still find and tidy files from the conversation.

## Gaps & notes

- **No folder kept in step on a computer** for a hosted household: files are reached through the app, or in the member's archive.
- **A file edited directly on the disk** keeps no former version.
- **Not read:** the old Word and Excel formats (`.doc`, `.xls`), files locked with a password, a PDF whose words are drawn as shapes, and HEIC photos on a hosted household. The screen says how many could not be read, not yet which.
- **No search** in the library's screen: one asks Maurice.
- **A dropped file is not filed by itself** yet; one asks for it.
- **Shared files are not offered in the composer**: only the member's own.
- **A file on a room's table** leaves with whoever put it there.
- What Maurice concludes from accounts is to be checked against the papers.
