# A terminal signed in from elsewhere

The `maurice` command (Maurice CLI) opens a project in OpenCode, in containers
of its own on somebody's Mac. Projects themselves are not in this version: what
a terminal finds here is the household's model, lent within a ceiling.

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
without use end it, and so do closing one's other sessions, a PIN reset and a
change of password.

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
- The command runs on a Mac with Docker only.
- The ceiling is the household's, not each member's.
