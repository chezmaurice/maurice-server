# Working on a project from another computer

The `maurice` command opens a project in OpenCode, on a copy, in containers of
its own. On the machine the household runs on it reads the project on the disk.
From anywhere else it goes through the household's API: a member, or a guest a
project is shared with, lets their terminal in, copies the project, and sends
back a **proposal** that the project's owner looks at and publishes.

## Letting a terminal in

`services/terminals.ts`. The terminal types no password.

1. `POST /api/auth/terminal { name }` → 201 `{ code, poll, expires_in, household }`.
   The code is eight letters, good for ten minutes and one use. Rate limited per
   address; kept in memory.
2. The member types the code in the app (*Settings → My devices → Terminals*).
   `POST /api/me/terminals/look { code }` → `{ name }`, who is asking;
   `POST /api/me/terminals/let-in { code }`. From a session only, never with an
   API token.
3. `POST /api/auth/terminal/token { poll }` → 202 until then, `{ token, member,
   household }` once, 410 after.

`GET /api/me/terminals` and `DELETE /api/me/terminals/:id` show and end them. A
token has the scope `projects`: it opens `/api/workshop` and is refused
everywhere else, and no other credential opens `/api/workshop`. Ninety days
without use end it.

## What it reaches

`routes/workshop.ts`. Nothing there writes in a project, publishes or runs.

- `GET /api/workshop` → the member, the household, the active projects that have
  a folder: theirs and those shared with them.
- `GET /api/workshop/projects/:id` → its documents with what was read in them,
  its actions as the files are now, the fingerprint of its database, its
  version, and what became of the member's proposals.
- `GET …/documents/:file`, `GET …/database`.
- `GET /api/workshop/engine` → what its actions run on here.
- `POST …/proposals { note, actions }`, `DELETE …/proposals/:id`.
- `DELETE /api/workshop/session` ends the token.

The copy goes to a model of that person's choosing. So it holds nothing that is
closed to Maurice, no document a third person put there, and no database with a
third person's rows (`database_withheld`). Notes are never in it. A copy already
made stays where it is when the share ends.

## A proposal

`services/projectProposals.ts`. `actions` is a list of `{ folder, was, files }`:
`was` holds the fingerprint of each file it was made from (409 `changed` when
they are no longer those), `files` the texts, or null to take the action away.
One waits at a time from each person; another takes its place under another id.
It is gone when its author leaves the project.

To the owner, from a session:

- `GET /api/projects/:id/proposals`, `GET …/proposals/:proposal` → what it
  changes line by line, the notes' fields it would read (`notes_new`: those it
  did not read before), and what the owner has not published yet and would go
  with it (`also`, `also_hash`).
- `POST …/try { on }`: for four hours their turns run the project with it, on a
  copy of the database and without writing any file, whether or not the project
  is shared. Nobody else sees it.
- `POST …/publish { also_hash, note }` puts it in the project's folder and
  publishes a version, in one go; 409 when anything moved since it was shown.
  The project's people accept that version as any other, its author included.
- `POST …/refuse { why }`.

`project.proposals` counts those that wait and `project.trying` names the one
being tried. Its author sees what became of theirs at the same address.

## Gaps

- One address at a time: a household does not know the others its member is in.
- The command runs on a Mac with Docker, and is handed over as an archive.
- The model's key is that person's own; a household lends none.
- Documents and database do not come back from a copy made over the network.
