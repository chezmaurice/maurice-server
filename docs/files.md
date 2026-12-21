# The files library — interface contract

Status: **written on 21 December 2026 on the branch `files-shared`; not released.**
For the apps, and for the clients that will show the library in a system's own
file browser (Files and the Finder, Android's document picker, the Windows
Explorer). The rules live in `server/src/services/files.ts`.

## Who owns, who sees

- Every folder and file has one owner. An owner shares a folder — with all it
  holds, now and later — or a single file with members of the household, never
  with a guest.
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
| `POST /upload` (multipart: `file`, `folder_id?`, `name?`) | |
| `PATCH /:id` `{name?, folder_id?}` | |
| `GET /:id/raw` | the bytes; `?version=` for a former content, `?download=1` to be offered it as a file |
| `PUT /:id/content?base=<version>` | the body is the file. `409 {code: "changed", file}` when it has moved on since `base`: keep both. The former content becomes a version |
| `GET /:id/versions`, `POST /:id/versions/:version/restore` | |
| `DELETE /folder/:id`, `DELETE /:id` | to the trash |
| `GET /trash`, `POST /trash/:id/restore`, `DELETE /trash/:id`, `DELETE /trash` | the owner's; removing from the trash is for good |
| `POST /:id/share` `{member_id}`, `POST /:id/unshare` `{member_id}` | by the owner; a member may unshare themselves |

`413 quota_exceeded` when the owner's current files would pass their quota.
A file carries `version`, `content_at` and `updated_at`. Names lose slashes and
control characters. Two items of one folder may bear the same name: a client
that writes them on a disk tells them apart itself.

Former contents and the trash are kept thirty days, or less when the owner's
quota runs out: the oldest go first, and never a current file.

## On a room's table

`GET /api/v1/composer/context/:cid/table/:key/files` lists the files behind a
`file:` or `folder:` entry, and `…/files/:id/raw` gives one, to anyone in the
room. An entry still leaves with whoever put it there.

## Maurice

Alone with a member who has files, or is shared some, he holds `browse_files`,
`read_file` (text, Markdown, CSV, PDF with a text layer) and `arrange_files`
(make folders, move, rename) — `server/src/services/fileTools.ts`. He deletes
nothing. A move that lets more people see an item is refused until it is asked
for explicitly. What another member shares or added reaches a provider only on
that member's own yes to it; Maurice is told that something is withheld.
