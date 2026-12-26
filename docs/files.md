# The files library — interface contract

Status: **written on 21 and 22 December 2026 on the branch `files-shared`; not released.**
For the apps, and for the clients that will show the library in a system's own
file browser (Files and the Finder, Android's document picker, the Windows
Explorer). The rules live in `server/src/services/files.ts`.

## On the disk

A member's library is a folder of plain folders and files, under the names they
see: `<dataDir>/library/<username>/`. The disk is what counts. The database
indexes it and holds what a disk cannot say: shares, former contents, authors.
Without it, the folder is still whole and in order; a member's own archive
carries the same tree under `files/`.

- `.maurice/` in that folder holds the trash, the former contents and the
  owner's id. When it is not there, the disk is taken for unplugged: nothing is
  written (`503 library_unavailable`) and nothing is taken for deleted.
- The machine's operator can give a member a place of their own disk, open in
  the Finder: `bun scripts/files-place.ts <username> <folder>`, server stopped.
  No route does it. That folder is watched; the others are looked at when the
  server starts and every hour. Its quota is the room the disk has. It is not in
  the household's archive, and erasing the member leaves their documents there.
- An item moved or renamed by hand stays the same item (told by its inode and
  birth time), with its shares and its past. One that is gone is marked missing
  and dropped from the index after thirty days; no byte is ever removed for it.
- A file edited in place on the disk moves its `version`, but its former
  content is not kept: only what is replaced through the server is.
- Hidden files, links and programs' temporary files are not listed. A code
  repository or a program's package is one folder, `whole: 1`: moved as it is,
  never listed inside, nothing put into it.
- Two items of one folder never bear the same name: the second becomes
  `name (2)`, and the answer says so. A client uses the name it gets back.

## Who owns, who sees

- Every folder and file has one owner. An owner shares a folder — with all it
  holds, now and later — or a single file with members of the household. With
  a guest, only when the two may reach each other (the guest's contacts); when
  that contact ends, so do the shares between them, for good.
- Whoever it is shared with reads, adds, replaces, renames and moves inside it.
  They cannot rename or move the shared item itself, move anything out of what
  they see, or move it where others than its present audience would see it.
- **What is put in a shared folder belongs to the folder's owner from then on**
  and counts in their quota. It stays when its author leaves the share or the
  household. An owner moving their own folder there hands it over whole, and
  the shares it had end.
- Deleting: the owner anything; another member a file they added themselves.

## Routes (`/api/files`, signed in)

An item one may not see answers `404`, like one that does not exist.

| Route | |
| --- | --- |
| `GET /` | `{folders, files, summary, shares, shared: {folders, files}}`. `folders` and `files` are the member's own, as before; `shares` maps an item's id to the members it is shared with; `shared` is what others share with them, each with `owner_id` and `added_by`, a share's root having no parent. Carries an `ETag`: with `If-None-Match`, `304` while nothing the member sees has changed. |
| `POST /folder` `{name, parent_id}`, `PATCH /folder/:id` `{name?, parent_id?}` | |
| `POST /upload` (multipart: `file`, `folder_id?`, `name?`, `attachment?`) | `attachment=1`: for a conversation, not filed in the library — see *Attachments*. `folder_id` is then ignored |
| `PATCH /:id` `{name?, folder_id?}` | |
| `GET /:id/raw` | the bytes; `?version=` for a former content, `?download=1` to be offered it as a file |
| `PUT /:id/content?base=<version>` | the body is the file. `409 {code: "changed", file}` when it has moved on since `base`: keep both. The former content becomes a version |
| `GET /:id/versions`, `POST /:id/versions/:version/restore` | |
| `DELETE /folder/:id`, `DELETE /:id` | to the trash |
| `GET /trash`, `POST /trash/:id/restore`, `DELETE /trash/:id`, `DELETE /trash` | the owner's; removing from the trash is for good |
| `POST /:id/share` `{member_id}`, `POST /:id/unshare` `{member_id}` | by the owner; a member may unshare themselves |
| `GET /arrangements`, `POST /arrangements/:id/undo` | what Maurice arranged, a batch per call, and taking one back: `{undone, left}`, `left` naming what has changed since |

`409 disk_refused` when the disk would not do it (a locked file, a name too
long). `413 quota_exceeded` when the owner's current files would pass their quota.
A file carries `version`, `content_at` and `updated_at`. Names lose slashes and
control characters.

Former contents and the trash are kept thirty days, or less when the owner's
quota runs out: the oldest go first, and never a current file.

## Spare copies

Files of a member's own that are the same byte for byte
(`server/src/services/copies.ts`), compared on the machine. Left out: folders
closed to Maurice, attachments, empty files.

- `GET /copies` → `{groups: [{hash, size_bytes, keep, spare, doubt, all, files}],
  folders: [{id, files}], pending, label, place}`. Of each set `keep` stays and `spare`
  may go; `doubt`, among `spare`, are those whose name bears another number
  (`28.pdf` with the content of `27.pdf`): one document may be missing, so leave
  them unticked; `folders` hold nothing but spare files, all told; `pending` counts what
  is not compared yet: ask again; `label` is the Finder tag's name, or null; `place`
  `{host, root}` says where that library is, for an app on the same Mac to show an
  item in the Finder, or null.
- `PUT /copies/:hash` `{keep: <file>}` or `{all: true}`, or `{}` to forget it: the
  member's word, kept with the content. Answers as `GET` does.
- `POST /copies/trash` `{files}` → `{trashed, left}`. Only what is spare now, each
  read again with the one that stays; a folder all of whose files are named goes
  as one thing.

The one proposed to stay is shared or in use rather than not, then not named a
copy, a backup or old, then the deeper in the folders. A file a project or a
recent conversation uses, or shared with someone who does not see the one kept,
is never spare.

In a library with a place of its own on a Mac, spare files, or the whole folder,
carry a Finder tag, those in doubt excepted ("Spare copy", in the member's language). It comes off as soon
as it no longer holds; the member's own tags are left alone, and a tag they take
off is not put back.

## A project's folder

`server/src/services/projectFiles.ts`. `/api/projects` rows carry `folder`: null, or
`{id, name, path, files, shared_with, place}`.

- `PUT /api/projects/:id/folder` `{folder}`: `"new"` for one that bears the project's
  name at the top of the library (the one there already, if there is), a folder's id,
  or null. `409` for one a project cannot have: another project's, another member's.
- `GET /api/projects/:id/gather` → `{folder, reading, kinds, items}`: what is outside it
  and of the kinds chosen (`documents/kinds.ts`), by the cards of what has been read. A
  folder is proposed whole when at least 80 % of what is read in it belongs, and half of
  it is read. Folders closed to Maurice, attachments and other projects' folders are left
  out, and a folder that holds one is not proposed whole. `PUT` with `{kinds}` chooses.
- `POST /api/projects/:id/gather/move` `{items, skip}` → `{moved, files, left, batch}`.
  Only what the list holds now is moved; `skip` is remembered; `batch` is undone like any
  arrangement. `409 no_folder` when there is none.

In a conversation, `gather_for_project` gives Maurice the same list and moves nothing.

- `GET /api/projects/:id` carries `screens: [{id, title}]`: the pages its folder gives it,
  titled in the member's language. The one there is so far, `bank`, comes with the first
  statement `documents/statements.ts` can read.
- `GET /api/projects/:id/screens/bank?bg=&ink=&accent=` (colours as six hex digits) is a
  whole HTML page, data included, whose policy allows no request. It is given no token. A
  click on a document posts `{open: {id, pdf}}` to the message handler `maurice`; the app
  fetches the file itself, with `as=pdf` when `pdf` is true.
- `GET /api/files/:id/raw?as=pdf`: the PDF an electronic invoice (UBL) holds; the file
  itself when it holds none.

## Attachments

What is attached to a conversation is kept apart from what a member files
(`server/src/services/attachments.ts`): in one folder at the top of their
library ("Attachments", in their language), with a folder per conversation.

- Upload with `attachment=1`; the file moves to the conversation's folder when
  `PUT /api/v1/composer/context/:cid` or `POST …/table` names it. The first
  conversation keeps it. A client that files in the library sends `name`, or
  `attachment=0`: an Apple app of build 79 or later that sends no `name`, no
  `folder_id` and no `attachment` is taken to be attaching.
- The folder bears the conversation's title and follows it, unless the member
  renamed the folder. Empty, it goes.
- Unused for thirty days — its conversation silent or gone, and no other active
  conversation, project, theme or share that uses it — an attachment goes to
  the trash, for thirty more. With a deleted conversation, within the hour.
- **Taken out of there, by whatever means, it is kept.** So is what is brought
  back from the trash, and what the member put there themselves. A *Keep*
  button is a `PATCH /:id` with another `folder_id`.
- `GET /` carries `attachments`: null, or `{folder_id, folders: {<folder>:
  <conversation>}, files: {<file>: {conversation_id}}}` — the provisional files.
- Maurice's `move_all` and `clear_empty` from the top leave that folder alone.

## On a room's table

`GET /api/v1/composer/context/:cid/table/:key/files` lists the files behind a
`file:` or `folder:` entry, and `…/files/:id/raw` gives one, to anyone in the
room. An entry still leaves with whoever put it there.

## Maurice

Alone with a member who has files, or is shared some, he holds `browse_files`
(with an overview by type, year and folder; a document he has read shows its
type, title and date in the list), `read_file` (text, Markdown, CSV,
PDF, Office and OpenDocument files, scans and photos), `show_file` (a card in
the thread: `data = {card: "files", files: [{id, name, kind, size_bytes, folder}]}`),
`duplicate_files` (same content, compared on the
machine) and `arrange_files` (make folders, move one or many, rename, send
empty folders to the trash; each call undone whole for thirty days) —
`server/src/services/fileTools.ts`. He deletes no file. A move that lets
more people see an item is refused until it is asked for explicitly. What another member shares or added reaches a provider
only on that member's own yes to it; Maurice is told that something is withheld.

**Reading.** `GET /reading` → `{on, read, waiting, unread, paused, provider}`
(`provider` null: no model here can read, offer nothing); `PUT /reading {on}`,
`409 consent_needed` when the member has not agreed to the provider. Off by
default; off again, everything kept is forgotten. At most 500 documents a day
per member; `MAURICE_FILES_READ_A_DAY` sets another figure. A card holds a `kind` from a
fixed list (`documents/kinds.ts`), named in the member's language, the document's
date and the period it covers. When cards are written otherwise (`READER`), they
are written anew from the text kept.

**Accounts.** Off by default, and for one folder with all below it: `PUT
/folder/:id/accounting {on}`, the owner's; `409 reading_off` when Maurice does not
read the library. The figures of the invoices, credit notes and receipts there
are then drawn from the text kept (`documents/invoices.ts`) and read at `GET
/folder/:id/invoices` → `{on, waiting, invoices}`, amounts in cents. The program
adds them up, looks for each in the text and checks the account number; what does
not hold is in `problems` (`missing:…`, `sum:…`, `not_in_text:…`, `iban`,
`due_before_date`, `duplicate`, `unread`), never corrected. No app shows them yet. `PUT /folder/:id/private
{private}`, the owner's: Maurice then knows the names below it and nothing
else. Folders carry `private` (0 or 1). See `server/src/services/documents/`.
