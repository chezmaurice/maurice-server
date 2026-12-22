---
title: The files library
date: '2026-12-22'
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

Replacing a file keeps the former content as a version, restorable for thirty days. Deleting sends to the trash, for thirty days.

## Maurice's hands in it

In a conversation held alone with him, once there is something in the library, Maurice has four tools (`services/fileTools.ts`): `browse_files`, `read_file` (text, and PDFs that hold text), `duplicate_files` (same byte for byte) and `arrange_files` (make folders, move, rename, send empty folders to the trash). He **deletes no file**, says how he means to arrange things and waits for the yes, and a move that would let more people see an item is refused until asked for by name. All he arranged for one request is undone in one go, for thirty days, by asking him or from the app. What another member shares is read by him only when that member agreed to the model's provider; otherwise he is told something is withheld, not what.

A turn that works in the files has fourteen tool rounds instead of six, and what he arranged is told to the turns that follow. Tried on 22 December 2026 with the hosted default (DeepSeek V4.1 Flash) on invented papers: filing and undoing held in every run of the last series, reading amounts did in most — an unpaid invoice was overlooked in one run out of four.

## Attaching to a chat

A file becomes context through the [[maurice-composer|composer]]: pick a document in a chat and it is uploaded to the library *and* attached. **Text files** become text in the system context; **PDFs and images** become content blocks on the user turn, so Maurice sees the document itself.

## Ships vs. exists

Folders, uploads, quota and attaching ship in every app. Sharing, versions, the trash and Maurice's tools are in the server from 22 December 2026; the Apple screens that show them (`LibraryView.swift`) are on TestFlight for internal testers, not on the App Store. Android, Windows and Linux do not have them yet: there, Maurice can still find and tidy files from the conversation.

## Gaps & notes

- **No folder kept in step on a computer** for a hosted household: files are reached through the app, or in the member's archive.
- **A file edited directly on the disk** keeps no former version.
- **Maurice does not read**, when he goes through the library, photos, scans without text, spreadsheets or word-processor documents. A photo or a scan attached to the conversation itself he does see.
- **No search inside files** in the library's screen.
- **Shared files are not offered in the composer**: only the member's own.
- **A file on a room's table** leaves with whoever put it there.
- What Maurice concludes from accounts is to be checked against the papers.
