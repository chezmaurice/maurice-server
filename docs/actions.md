# Actions of a project

An action is something a project teaches Maurice to do: "are we up to date?"
in one that keeps accounts. It is not part of Maurice. It is three files in
the project's own folder, read each time they are used, written by hand or by
a coding agent, and it rests on nothing but what this page describes.

```
<the project's folder>/Actions/<any name>/
  ACTION.md    name, description, and the instructions in words
  action.js    what it does
  input.json   what it is to be given (optional)
  view.html    how it is shown (optional)
```

## Versions

What runs is a version of the project: all of its actions with what their files
hold (`ACTION.md`, `input.json`, `view.html` and every `.js`), and the project's
name, goal and instructions, kept together when its owner publishes them, on the
project's page in the app. A file changed or added afterwards does nothing
until the next version; an action whose folder is taken away stops at once. No
tool of Maurice's publishes, accepts or puts anything in `Actions`.

- `GET /api/projects/:id/version` → to its owner `{ version: { number, note,
  published_at }, pending: { hash, added, changed, removed, instructions,
  renamed },
  gone }`; `pending` is null when nothing changed.
- `POST /api/projects/:id/version { hash, note }` publishes what was shown
  (409 when it changed since). `note` is the owner's word to the others.
- `GET /api/projects/:id/actions` → `{ actions: [{ id, name, description, hash,
  approved: "yes" | "changed" | "new", notes: [field], files: [{ name, text }] }] }`.

## While you make them

`PUT /api/projects/:id/developing { on, hash }`: for four hours, or until turned
off (`hash` is the `pending` they were shown; 409 when something else waits), its owner's own turns and views run the files as they are. Off at first, for
each project apart. When the project is shared, these are tries: they run on a
copy of the database, made at the first one and thrown away at the end, and
`project_write` answers `{ id: null, name, trial: true }` and writes nothing.
The others stay on the published version.

## Where they are used

An action is used in its project's conversations. The member may open a
project's actions to all their conversations held alone with Maurice, on its
page (`PATCH /api/projects/:id { actions_everywhere: true }`); they still see
that project's files and keep its database, and no other. In a shared
conversation there are none.

A change can also be made apart, by someone else, and proposed: nothing of it is
in the project until its owner publishes it ([terminal.md](terminal.md)).

## In a shared project

Each person says yes to a version, whole. From the moment a new one is
published, no action runs for them until they accept it: two ages of a program
on one database would damage it. They are shown the owner's note as the
owner's, and beside it what Maurice himself sees has changed.

A project's owner may share it whole: its folder, its actions and the one
database they keep. The people it is shared with run the version its owner
published, on the same data; only the owner writes in its `Actions` folder,
publishes, changes the project or goes back to a copy of its database.
Each person's conversations are their own, and so is the choice to have the
actions in all of them. In a conversation of several people there are none.

`member` says at whose word an action runs: keep it beside what is noted when
it matters who did it. The project's page also says who had which action keep
or write something, and when, whatever the action does.

Maurice keeps, by himself, whose each row is: that of the person at whose word it
was put in, and of whoever changes its words after them. A figure, a date or a
box changed makes nobody an author, so **keep a state as a number, not as a
word**. When their account is erased, or when the owner asks for it after they
left, the rows that are theirs alone go, from the copies too. Those they wrote
with others stay until the owner decides, and meanwhile the actions may be held
back. So **note one thing per row**, change it with `UPDATE`, and never gather
what several people wrote in one row or one JSON text. What is copied from a row
into another that stays is not followed. Other rows may still point to one that
is gone. `PRAGMA secure_delete` is refused.

Maurice has a shared project's actions only while all of its people have agreed
to the model's provider, which reads what the actions answer.

- `POST /api/projects/:id/people { member_id }` asks someone in (the owner; 409
  `no_folder` when the project has none); `DELETE /api/projects/:id/people/:member`
  takes them out, or is how they leave.
- `GET /api/projects/invitations`; `POST /api/projects/invitations/:id { accept, version }`
  (409 `provider` when they have not agreed to it yet).
- `POST /api/projects/:id/version/accept { number }`: their yes (409 when a later
  one was published). `GET /api/projects/:id/version` gives them `waiting`.
- `DELETE /api/projects/:id/people/:member/notes`: the owner takes out the notes
  of someone who left; `?together=keep` or `erase` for the rows of several.
- `GET /api/projects/:id/changes` → `{ changes: [{ who, action, at }] }`.

## ACTION.md

Between two `---` lines at the head, `name:` and `description:`, `screen:` for a screen and
`schedule:` for an hour (both below), `notes:` for what it reads of the
owner's notes (`project_notes`). The
description is what Maurice reads to know when to use it: say what it answers
and how people ask for it. The rest is for people. A folder without these, or
without `action.js`, is not an action yet. `visibility: app` keeps it for the
project's views: Maurice is not told of it.

## input.json

A JSON Schema of type `object`, which the model fills from the conversation.
Without it the action takes nothing. The server does not check what is given
against it: the action does.

## action.js

A standard module. It may import the `.js` files beside it (`./name.js`).

```js
export default async function ({ input, db, callTool, today, locale, member, scheduled }) {
  const { files } = await callTool("project_files");
  const read = await callTool("project_read", { ids: files.slice(0, 3).map((f) => f.id) });
  return {
    content: [{ type: "text", text: "What Maurice needs to know to answer." }],
    structuredContent: { /* what the view shows */ },
  };
}
```

- `project_files` → `{ files: [{ id, name, folder, size, modified, kind, title, date, period, parties }] }`.
  Everything in the project's folder but its actions and what is in a private
  folder. `kind` and what follows come from the reading of the documents, when
  it is on (docs/files.md).
- `project_read { ids }` → `{ files: [{ id, text } | { id, error }] }`. The
  content of a CSV, XML or other text file; the text read from a PDF or a scan.
- `project_notes` → `{ notes: [{ id, title, type, modified, fields, body? }] }`.
  The notes its owner put among the project's sources, one by one or by their
  type, as they are in the garden at that moment, a thousand at most; never the
  rest of the garden. It gives only what `ACTION.md` names at its head:
  `notes: status, next_action, body`, where `body` is the text and every other
  word a field of the front matter, left out of `fields` when the note has none.
  Without that line the tool refuses. `error` says a note's front matter could
  not be read. They stay the owner's: run by someone the project is shared with,
  it answers `{ notes: [], withheld: true }`. What the action keeps in the
  database or writes from them is seen by everyone in the project, and what it
  puts in `content` goes to the model.
- `project_write { name, text }` or `{ name, base64 }` → `{ id, name }`. A file
  in a folder the project keeps for them (*Produits*, *Produced*…), and
  nowhere else. The same name replaces, the former content staying as a
  version. It is written at once: it stays if the action fails afterwards. 50
  files and 20 MB a call, 200 MB in all for the project, former contents
  included, and never at the cost of the member's own trash or former
  versions. These files are not read as documents.

### The owner's tools

An action may also call functions of its owner's tools — their mail, their
notes, the MCP servers they added — and put a question to the household's
model. None is there at first: the owner ticks them one by one on the project's
page, under Tools (`GET` and `PUT /api/projects/:id/tools`), and the action
names those it uses at the head of ACTION.md:

```markdown
tools: email__search, email__move, ask_model
```

A function that is not both ticked and named refuses, and says which of the two
is missing. Ticking all of a tool takes its functions of that day; one that
appears later stays off. `callTool(name, args)` gives back the object the
function answers, and throws when it fails.

- **What changes something** (`changes: true`) runs only when the action was
  started from a view just after a press of the member's, which the app
  vouches for (`{ input, pressed: true }`, heeded from an app's session and
  never from an API token): not when a screen opens, not at an hour, not in a
  turn of Maurice's. What a tool does not say of itself is taken to change
  something, and so is everything on a server the member added, whatever it
  says, until they say on the Tools page that they believe it. Each change is in
  a list on the same page. It stays done if the action fails afterwards.
- **In a shared project** they answer the owner alone; the others get
  `{ withheld: true }`. A try gets `{ trial: true }` from what would change
  something.
- **Mail**: `email__move`, `email__archive`, `email__mark_read`,
  `email__delete` (to the trash, never beyond) and `email__send` exist for
  actions only: neither Maurice in a conversation nor a connected client has
  them. A message is named by its `uid` and its `message_id` together; one that
  no longer matches is left alone and listed in `not_found`. 200 messages a
  call.
- **Sending**: `email__send` puts a message forward and answers `{ held: true }`.
  Once the action has ended well, its answer has `confirm`, which the app keeps
  from the view and shows in a window of its own: recipients, subject, text. On
  a yes it posts `/api/projects/:id/sends/:token` (once, within ten minutes,
  from an app's session), and the view reads what left in
  `structuredContent.sends: [{ to, subject, sent, summary }]`. Ten a run; no
  hidden copy, no attachment.
- **`ask_model { prompt, material?, json?, max_tokens? }`** → `{ text, data }`.
  `material` is handed over as third parties' words. It is the household's
  model, counted in its budget; everyone whose words are in the project must
  have agreed to its provider. 200 000 characters a question, 60 questions a run.

The time spent waiting for them does not count in the program's 30 seconds; the
run as a whole has 90, or five minutes at an hour
(`MAURICE_ACTION_SECONDS_IN_ALL`). Searching the web and reading a page are not
offered to actions.

### db

The project's database: SQLite, shared by all its actions, theirs to make what
they like of. Maurice knows nothing of what is in it.

- `db.query(sql, params?)` → rows, as objects; `db.run(sql, params?)` →
  `{ changes, lastId }`. Neither is awaited. `params` is a list, or an object
  for `:name`. Without `params`, `run` takes several statements.
- What an action did is kept only if it ends well: an error, a time out or an
  answer with `isError: true` leaves the database as it was. The actions of a
  project run one at a time.
- Its process has one gigabyte of memory, or four tenths of a container's ceiling
  when there is one (409 MB in a hosted household); past that it is stopped.
- SQLite runs in the action's process over a copy in memory, with no file
  within its reach. 50 MB at most; no FTS5.
- A copy is kept before the tables change and before the first change of a day:
  the last ten, and the first of each day for thirty days: `GET /api/projects/:id/database` lists them, `POST …/database/restore
  { copy }` goes back to one, which is undone the same way. The database is
  erased with the project.

### own

A second database, used like `db`, that Maurice keeps for whoever runs the
action: no other member reads it, and it is never in the copy a terminal works
on. What comes from someone's mail or other tools belongs there, not in `db`.
It goes with the project, or when the person leaves it. No copies are kept of
it: what is erased there is erased.

### What it answers

An MCP tool result: `content` goes to the model, as the words of a
third party; `structuredContent` goes to the view as it is, and never through
the model.

It is interpreted by QuickJS in a process of its own: no disk, network,
other process, timers or `Intl`. On macOS the system closes that
process too (`confined.ts`): no network, no other program, no file but the
project's database; on Linux the interpreter and the container are the walls. 30 seconds (`MAURICE_ACTION_SECONDS`), 40
million characters read, notes included, 400 000 answered. The program has 512 MB, SQLite 256,
one query's answer 64 million characters, and the process as a whole 1 GB: it
is ended when it goes over. It asks the server at most 500 things in a run, one
at a time; a `project_read` of more than 1 000 files counts as one for each
thousand.

In a conversation of the project held alone with Maurice, each action is a
tool, `action__<name>`. It runs with the member's rights; what another member
shares and has not agreed to send to the model's provider is left out.

## view.html

An [MCP App](https://modelcontextprotocol.io/extensions/apps/overview)
(`io.modelcontextprotocol/ui`, 2026-01-26), 200 000 characters at most. It is
kept with the answer, as its data is: changing it later changes nothing in the
answers already given. In the message it is the `view` of a `tool_data` block
`{ card: "app", title, result, resourceUri, view }`. The app shows it in a
sandboxed frame that reaches no address, and opens for it a PDF, a picture or a
text, a web page or a drawing being shown as text; other kinds open from the
library. Maurice's components are put at its
head (`server/src/services/actions/components.js`, where each is
described):

```html
<title>Are we up to date</title>
<mc-row><mc-figure id="n"></mc-figure></mc-row>
<mc-table id="t"></mc-table>
<script>
maurice.onResult((data) => {
  document.getElementById("n").value = { label: "Without a document", value: data.missing.length, type: "number", tone: "warn" };
  document.getElementById("t").value = { columns: [{ key: "party", label: "Party" }, { key: "amount", label: "Amount", type: "money" }], rows: data.missing };
});
</script>
```

Only the scripts written in `view.html` run (a nonce is put on each, and a
library is known by its hash): an `onclick="…"` attribute does nothing, nor does
a script that comes in a text the view shows. Use `addEventListener`, and
`textContent` rather than `innerHTML`.

`<mc-figure>`, `<mc-table>`, `<mc-document>`, `<mc-row>`, `<mc-field>`,
`<mc-button>`, `<mc-form>`, `<mc-chart>` (bars, a line or a ring, drawn with
Chart.js, its figures a press away). Money is in cents. A
view made with another MCP Apps library works too, within the same limits.

A drawing of one's own may use D3: `<script src="maurice:d3"></script>`, with
the colours `var(--series-1)` to `var(--series-8)`. `maurice:` is not an
address: the kept view names the library and its version, and the app puts its
text there (`GET /api/projects/libraries/:name`, Chart.js 4.6.4 and D3 7.9.2).
Without it `<mc-chart>` shows its figures as a table.

`maurice.run(name, input)` runs an action of the project from the view
(`POST /api/projects/:id/actions/:slug { input, pressed }`) and gives back its
`structuredContent`; a failure is thrown, in its words. The answer kept in the
conversation does not change: a view that shows a living state runs its reading
action again when it opens.

What the host answers: `ui/initialize`, `ping`, `tools/call` for
`open_document { id }` and the project's own actions by their slug, and the notifications `initialized` and
`size-changed`; it sends `tool-input`, `tool-result` and
`host-context-changed`, and answers `ui/open-link` as below. Any other request
is refused.

`maurice.openLink(url)` asks the app to open an address (`ui/open-link`), and an
ordinary `<a href>` does the same: a view reaches no address itself. The app
opens `https`, `http` and `mailto` in the browser or the mail app, and shows the
whole address first, for an address can carry out what the view has read. The
member may say yes to a site for good, for that project, and take it back from
the project's menu; that yes counts just after a press in the view only, so none
opens a page by itself. It gives back `true` if the address was opened. An app that does not know the request refuses it: keep the
address readable beside the button.

### The table

`<mc-table>` takes `search: true` (a field that filters the rows), `sortable:
true` with `sort: { key, down }` for the first order, and `select: { actions:
[{ label, main, onPress(rows) }] }` (a box on each line, and buttons that act on
those ticked). A text may be `{ text, note }`, a second and smaller line; an
amount in a `signed` column is green above zero.

## Screens

An action whose ACTION.md says `screen: <title>` (40 characters) is a screen of
its project: the app lists it under the project's name, and a press shows its
`view.html` in the whole of the main pane, without a question asked. It is run
each time it opens, with an empty `input`. With `visibility: app` as well,
Maurice does not have it as a tool; without it, it is both.

Beside `content` and `structuredContent` it may answer `badges: [{ text, tone }]`,
shown next to its title: three at most, of 16 characters, `tone` being `good`,
`warn`, `bad` or `none`. The server keeps the last ones in memory, for each
person, and says they are `stale` once the program, the project's database or
the day has changed; the app then runs the screen again. A file added to the
folder is seen when the screen is next run.

- `GET /api/projects/:id/screens` → `{ screens: [{ slug, title, badges, stale }] }`.
- `POST /api/projects/:id/screens/:slug` → `{ title, view, result }`: it is run,
  and `result` is its MCP tool result, a failure included.

The view is held as any other, in the same frame and with the same rights. The
host context says `displayMode: "fullscreen"`, `maurice.full` says so to the
view, and the page scrolls by itself.

## By itself, at an hour

The owner of a project may have an action run every day, on some days of the
week or on one day of the month, at an hour of the household's time, on the
project's page. Nothing runs so until they turn it on there; Maurice cannot. No
model is called.

`schedule:` in ACTION.md suggests when: `every day 08:00`, `every monday thursday
07:30`, `every month 5 08:00` (31 is the last day of any month). An action with
`required` fields in its `input.json` cannot run by itself; one whose fields may
all be left out can only if it suggests an hour. It is given an empty `input`,
and `scheduled` is true.

It is silent unless it answers `notify: "a sentence"` (200 characters), sent to
the owner as a notification that opens the action's screen, or the project. A
failure is told once, until it has worked again. After the machine was off,
however long, it runs once.

What runs is the published version, on the project's data, at its owner's word
and with their rights, once for everyone in the project; while the owner is
alone in it and has development mode on, their files, as in their own turns. A
finished project's hours wait; an action taken out of the folder is turned off.

- `GET /api/projects/:id/schedules` → its owner's `{ schedules: [{ action, plan:
  { every, days, at } | null, on, suggested, next_at, last_at, last_ok,
  last_said }] }`, of the published actions that can run by themselves. `every`:
  `day`, `week` (`days` 1 Monday to 7 Sunday) or `month` (one day).
- `PUT /api/projects/:id/schedules/:action { every, days, at, on }`.
- `POST /api/projects/:id/schedules/:action/run` runs it now, sends nothing,
  leaves its hour as it is, and `scheduled` is false.

## A request, not an action

What needs judgement rather than a program can be asked of Maurice at set hours,
in plain words, by anyone in the project, for themselves
(`services/projectRequests.ts`). That is a turn of the model; it may call the
project's actions, those that need to be told something included.

- `GET /api/projects/:id/requests` → the member's own `{ requests: [{ id, text,
  plan, on, paused, next_at, last_at, last_ok, last_said, conversation_id }] }`.
- `POST` there `{ text, every, days, at, on }` writes one; `PUT …/:request`
  changes it, `DELETE …/:request` removes it and leaves its conversation.
- `POST …/:request/run` asks it now → `{ conversation_id }`, where to follow the
  answer.

## Not there yet

A history of the actions' own files; rooms; apps
other than Apple's, which show Maurice's words without the view.
