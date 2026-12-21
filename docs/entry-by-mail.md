# Entering a Maurice by mail — interface contract

Status: **agreed between the tower and the server, 19 December 2026; built and in use since Maurice 1.0.5 (21 December 2026). The path from an unknown address to a sign-up (`to_create`) was agreed on 21 December 2026, is written on both sides and tried on a local bench, and is not released.** This is the
contract between the three parties of the mail-only entry: the app, the tower
(the hosting and mail service) and the household server. It is written before
any code so that the tower and the server can be built in parallel.

## Principle

The tower attests that a mail address answered. The household decides who
comes in. The tower opens no session, knows no PIN and reads no household data;
the household sends no mail.

There is one mechanism: a link received by mail. No typed code, no QR, no
administrator password. The browser extension keeps its one-time code, which
is outside this contract.

## Vocabulary

- **Request**: what an app opens at the tower when it asks to enter. It has a
  secret `poll` token known only to that app install.
- **Link**: `https://account.<tower>/e/<token>`, the only thing a mail
  carries. Single use.
- **Attestation**: a short signed statement by the tower that an address
  answered, for one household and one use.
- **Fingerprint**: `sha256("maurice-address:v1\n" + lowercased, trimmed
  address)`, base64url. The address is put in Unicode NFC first; nothing else
  is normalised, so the app, the tower and a household compute the same
  value. A household can compute it. The tower stores neither
  addresses nor bare fingerprints once a mail has left: it keeps a keyed hash
  of the fingerprint (HMAC with a secret of its own), so a leaked tower
  database does not say which address is in which household.

## Lifetimes

| Thing | Lives | Uses |
| --- | --- | --- |
| Link to enter, link for a new PIN | 15 minutes | one |
| Link of an invitation | 24 hours | one; resending makes a new one and ends the old |
| Link confirming a sign-up | 24 hours | one |
| Attestation | 2 minutes | one (`jti` refused when seen) |
| Household nonce | 5 minutes | one |

## The attestation

A compact JWS signed with Ed25519 (`alg: EdDSA`, header `kid`).

| Claim | Value |
| --- | --- |
| `iss` | the tower's account origin |
| `aud` | the household's identity public key, as `/api/health` serves it |
| `sub` | the fingerprint of the address |
| `use` | `enter`, `pin` or `invite` |
| `nonce` | the nonce the household gave the app |
| `iat`, `exp` | `exp` is `iat` + 120 s |
| `jti` | random, unique |

The tower holds the private key. Public keys are served at
`https://account.<tower>/.well-known/maurice-attest.json` as
`{keys: [{kid, alg, public}]}` and the current ones are also built into the
server image, so a household verifies without any secret and without a network
call. A household fetches the document only when it meets an unknown `kid`,
and keeps the result.

`aud` is the identity key and not the host name, so an attestation follows a
household that moves and is worth nothing at any other household.

`sub` carries the fingerprint and not the address: the household computes the
fingerprint of each member's address and compares.

## Tower: what an app calls

All under `https://account.<tower>/api/app`. Rate limits apply per address,
per IP and per household; a limited call answers `429` with `retry_after`.

### `POST /signup` (exists; changes)

Request: `{first_name, name, email, lang, device: {kind, label}}`. No provider,
no access code. The `device` object is what tells the tower this is an app
that speaks this contract; such an app shows the terms on its sign-up screen
before it sends, and the tower takes them as accepted. An older app, which
sends no `device`, goes through the former path unchanged.
Answer: `{poll}`.

With `poll` in place of `email` — `{poll, first_name, name, lang, device}` —
the sign-up goes on from a request in `to_create`: the address is that
request's, already proved, so no confirmation mail leaves (the "ready" mail
still does) and the same request moves to `building`, then `approved` with its
household. The request must be in `to_create`, less than 24 hours old and not
used yet; the checks of a sign-up apply (name free, address without an open
account, limits). A refusal leaves the request in `to_create`, so the name can
be corrected and sent again. Answer: `{poll}`, the same. A `poll` that is not in
`to_create` (unknown, used, too old, or taken over by another app) answers `410`
`{error: "gone"}`; an `email` sent beside a `poll` is ignored.

### `POST /enter`

Request: `{email, lang, device: {kind, label}, use: "enter" | "pin", speaks?: ["to_create"]}`.
Answer: `{poll}`, always, whether or not any household knows the address. An
unknown address receives a mail that says so. When the app says it speaks
`to_create`, that mail also carries a link under "Create my Maurice" (below);
an app that does not say so gets the mail without it.

### `GET /requests/:poll`

One route follows a sign-up, an entry and a PIN request alike.

Answer: `{state, households?}` where `state` is one of:

| `state` | Meaning |
| --- | --- |
| `sent` | the mail left; nothing else is known |
| `undeliverable` | the address does not exist (hard bounce) |
| `to_create` | the link of the mail to an unknown address was opened: the address answered and no household knows it |
| `building` | sign-up confirmed, the household is being made |
| `approved` | the link was opened and, where asked, the device let in |
| `refused` | someone answered "this is not me" |
| `expired` | the link's time ran out |

When `approved`, `households` is `[{server, name, display_name}]`: every
household that knows the address (one, for a sign-up).

The comparison of networks between the device that confirms and the device
that waits is removed.

### `POST /requests/:poll/attest`

Request: `{server, nonce}`. The app first asks that household for a nonce
(below).
Answer: `{attestation}`. Allowed while the request is `approved`, for ten
minutes after the approval, with a fresh nonce each time and at most five
times per household: someone who takes more than two minutes to type a PIN
asks for another attestation, not for another mail.

### `POST /invitations/exchange`

For an app opened by an invitation link (universal link or app link).
Request: `{token, device: {kind, label}}`.
Answer: `{poll}`, a request already `approved` for that one household, with
`use: "invite"`. The app then follows the same two steps as everyone.

## Tower: the pages behind a link

`GET /e/<token>` on the account origin. On a phone or a Mac with the app, the
system opens the app instead of the page (universal links, app links); the app
then calls `POST /api/app/links/open` with `{token, poll?}`. The answer is
`{state}` when the link is this app's to open (a sign-up, an invitation, or an
entry it asked for itself, proved by its `poll`), and `{page}` otherwise: the
app opens that URL in the browser, which shows "This device is waiting". The
link is not consumed by the `{page}` answer. For an invitation the answer is
`{invite: true}` and the app calls `/invitations/exchange` with the same
token: that route alone consumes an invitation.

When the address asked about in `POST /enter` is the review instance's own,
the answer is `{poll, review: {server}}`: the app asks for the word and
presents both to that household (below). No mail is sent.

- Sign-up link: the click is enough, wherever it is made. Page: "It is done,
  go back to the app."
- Link of the mail to an unknown address ("Create my Maurice"; 15 minutes, one
  use). Who opens it is checked again first: if a household has come to know
  the address meanwhile, it is an ordinary link to enter. Otherwise, opened by
  the app that asked (it presents its `poll`), `/links/open` answers
  `{state: "to_create"}`. Opened by an app without that `poll`, it answers
  `{create: {poll, email}}` with a new `poll`: the link is the proof, the
  request is that app's from then on, and the former `poll` answers `404` —
  one holder only. The link is used up by that answer: the app must go on with
  the `poll` it was given, not open the link again. This is also what happens
  when a member asked twice and opens the first mail. In a browser, the page asks "Yes, it is me: create my
  Maurice"; only that button (a `POST`) moves the request to `to_create`, never
  the page's `GET`, which a mailbox's link scanner makes too. The page then
  says to go back to the app, and offers to open it.
- Entry or PIN link opened by the app that asked (it presents its `poll`): the
  request is approved without a page.
- Entry or PIN link opened anywhere else: the page "This device is waiting"
  shows the device's kind and label, its approximate city and its IP, with
  "Let it in" and "This is not me".
- Invitation link without the app: "Install the app, then touch the link
  again", with the store links. The link is not consumed by this page.
- A used or expired link to enter or for a PIN says so and says to ask again
  from the app: no app is waiting, so the page sends nothing. An expired
  invitation offers "ask <inviter> to send it again", which sets the address's
  state to `expired` for the household to show.

The city comes from a GeoIP database installed on the tower (DB-IP City Lite,
credited on the page); no third party is called.

## Tower: what a household calls

Under `https://account.<tower>/api/household`. A household signs each request
with its identity key: headers `Maurice-Household` (the public key),
`Maurice-Date` and `Maurice-Signature`, an Ed25519 signature over
`"maurice-household-request:v1\n" + method + "\n" + path + "\n" + date + "\n"
+ sha256(body)`, the date within five minutes. `path` is the path with its
query string as sent; `sha256(body)` is lowercase hex (of the empty string for
an empty body); the key and the signature are base64url without padding; the
date is ISO 8601 in UTC. A replay inside the five minutes only repeats an
idempotent call, within the limits below. The tower checks it against the
key it pinned for that household: at creation for a hosted household (read
from `/api/health`). The tower serves the households it hosts and no other:
a key it has not pinned is refused. No relay token is used on these
routes; the push and metadata relays keep theirs for now.

Limits, answered with `429` and `retry_after`: 20 invitations per household
and per day, 3 sends per address and per day. The invitation mail names the
household and the inviter and carries no free text.

### `POST /addresses`

Request: `{email, lang, invite?: {first_name, inviter_name}}`.
Records that this household knows the address. With `invite`, also sends the
invitation mail. Answer: `{id}`.

### `DELETE /addresses/:fingerprint`

The household no longer knows the address (member removed, address changed).

### `GET /addresses/:id`

Answer: `{state: "sent" | "undeliverable" | "opened" | "expired"}`, for the
Members screen. An address recorded without an invitation (the owner's, set by
the tower) answers `opened`.

### `POST /provider` (exists)

Unchanged, but a household is now born without a provider: no default model is
set at creation. The household's Scaleway identity stays, for dictation and
embeddings only.

## Household: what an app calls

### `GET /api/health` (exists; adds)

Adds `entry: {mail: true, provider: string | null, members: number}` so an app
knows the household speaks this contract.

### `POST /api/auth/nonce`

Answer: `{nonce}`. Unauthenticated, rate limited.

### `POST /api/auth/attested`

Request: `{attestation, device: {kind, label, install_id}, pin?, new_pin?}`.

The household verifies signature, `aud`, `exp`, `jti` and `nonce`, then finds
the member whose address has the fingerprint `sub`.

| Case | Answer |
| --- | --- |
| No member has this address | `404 unknown_member` |
| `use: enter`, one-member household | session |
| `use: enter`, member has a PIN, none sent | `401 pin_required` |
| `use: enter` or `invite`, several members, member has no PIN, none sent | `409 pin_to_choose` |
| `use: invite`, `new_pin` sent | PIN stored, session |
| `use: pin`, `new_pin` sent | PIN replaced, the member's other sessions closed, session |

An attestation that met `pin_required` or `pin_to_choose` may be presented
again with the PIN during its two minutes; the `jti` is spent only when a
session opens. Wrong PINs count against the member as they do today.

### Members

`POST /api/users` takes `{display_name, email, role}`; the address is unique
in the household. A household whose owner has no PIN refuses with
`409 owner_pin_first`, and the app asks the owner to choose one, saying why.
`POST /api/users/:id/invitation` resends; `PATCH /api/users/:id` with `email`
corrects the address and resends. Each member carries
`invitation: "sent" | "undeliverable" | "opened" | "expired" | null`.

### Provider before the first conversation

A hosted household without a provider (its default model names a provider it
holds no key for) answers a message that calls Maurice with
`409 provider_to_choose`. `GET /api/me/ai-consent` carries
`provider_to_choose` and, while it is true, `offered`: the providers to choose
among, alphabetical, none ahead. The owner chooses with
`POST /api/admin/provider` and reads `GET /api/admin/provider` until `pending`
is null; `current` is null until then. Each member consents to the provider
in place before their first turn, as today. A household on its own machine is
never asked: it sets its keys in its console.

### What tells a member

A new device entering and any change of PIN send a notification to the
member's other devices and write a line in "My devices".

## The account page

`GET` and `POST /account` on the account origin: the owner gives their address
and receives a new link to their account page by mail; the former link stops
working. The answer is the same whether the address is known or not. No
administrator password is asked there.

## On the machine

The admin console, which answers only on the machine, already makes a device
link for a member, with the reason written in the register of interventions.
It stays: a link to open, never a code to type. Today it is the one way into
a household at home (below).

## A household at home

Decided on 19 December 2026: the tower is the service of the households
hosted on its machines, and a household at home asks nothing of it. Such a
household is to send its own entry mails (through an SMTP account its
administrator sets) and serve its own links, signing with its identity key
what the tower signs for the others. **Not designed yet, and not built**:
until it is, a household at home is entered by the link its console makes on
the machine, and invites nobody by mail.

What it leaves open: an app that is given only an address cannot know which
household at home has it, since no service knows them all. The person would
have to name their household first.

## The review instance

The people who test the app for a store cannot read a mailbox of ours. The
review instance alone sets `MAURICE_REVIEW_ENTRY=<address>:<word>` (a word of
eight characters or more); `POST /api/auth/review` with `{email, word}` then
opens a session for the member who has that address. Everywhere else the
route answers `404`.

## The routes this replaces

Once the apps that speak this contract are out on every store, the old routes
answer `410` with `{error: "gone", see: "<this document's URL>"}`, and their
code is removed three months later. On the household:
`/api/auth/pair`, `/api/auth/login` by password, `/api/auth/password`.
`/api/auth/enroll` then takes the console's device links only. On the
tower: `GET /api/app/signup/:poll` and the administrator password of the
account page.

Before these routes open, the tower pins the key of every hosted household
already alive by reading its `/api/health`, once.

## Open

- Bounces by polling each pending send every 15–30 s for 10 minutes; the
  provider's events webhook (in beta) may replace it later without changing
  the `undeliverable` state.
