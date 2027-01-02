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
   `POST /api/me/terminals/look { code }` → `{ name, asked_seconds, address,
   same_network }`: who is asking, how long ago, from where, and whether that is
   the internet connection the app is on (`null`: cannot tell). The app says so
   before anything is let in, since a code may come from somebody else;
   `POST /api/me/terminals/let-in { code }`. From a session only, never with an
   API token.
3. `POST /api/auth/terminal/token { poll }` → 202 until then, `{ token, member,
   household }` once, 410 after.

`GET /api/me/terminals` and `DELETE /api/me/terminals/:id` show and end them. A
token has the scope `projects`: it opens `/api/workshop` and is refused
everywhere else, and no other credential opens `/api/workshop`. Ninety days
without use end it, and so do closing one's other sessions, a PIN reset and a
change of password.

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

## The household's model

`services/terminalModel.ts`, `routes/workshopModel.ts`. Whoever works either
gives Maurice CLI a key of their own, which stays on their Mac, or uses the
budget of their own Maurice. Then the command calls the household, which calls
the provider: the provider's key never leaves the server.

- `GET /api/workshop/model` → `{ open, why, message, left, models }`. `left` is
  the share of the month's ceiling that remains; no amount, a member reads none.
- `POST /api/workshop/model/chat/completions`, in the shape of OpenAI's. Text
  only, and only the fields the service names; the models are those the member
  may use in the app, the household's default first.

What bounds it:

- **The admin's ceiling**, per calendar month, for the whole household:
  `GET, PUT /api/admin/terminal-budget { monthly_eur }`, null by default, which
  is closed. It is a part of the household's budget, never more: every cap of
  `services/budget.ts` applies too.
- **No free trial** (409 `trial`). The tower writes `MAURICE_PAID=1` in a
  household's env file once somebody subscribed; a household with any line of a
  host's and not that one is on trial. `compose.household.yml` says
  `MAURICE_HOSTED=1` for all of them, those made by hand included.
- **No guest** (403 `guest`): they have their own household's budget.
- The member's consent to the provider, as for a conversation.

Each call is a line of `spend_ledger`, purpose `terminal`. It is written before
the call at the most it may cost, with the output it asks for (32 000 tokens at
most), and put right at what the provider counted: every ceiling sees the calls
under way, and one that is never counted, or that a restart cuts, stays at its
most. On a key of the admin's own (services/host.ts)
the household is billed nothing: the amount goes in `own_key_eur`, which counts
against the terminals' ceiling and nowhere else. A member has six calls at once (429 `busy`). When the terminal hangs up,
the answer is heard out for a minute so that its cost is the real one; a
provider silent for three minutes is given up. Nothing of what was said is kept
or logged.

## Gaps

- One address at a time: a household does not know the others its member is in.
- The command, Maurice CLI, runs on a Mac with Docker only.
- The ceiling on the household's model is the household's, not each member's.
- Documents and database do not come back from a copy made over the network.
