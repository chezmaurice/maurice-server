/**
 * How long a turn waits for a tool.
 *
 * A tool used to be waited for until it answered. On 28 December 2026 a mail
 * search took nearly twelve minutes: the reply was stuck behind it, "stop" was
 * received and changed nothing, and the next message was refused because a
 * reply was "already in progress". So:
 *
 * - a stopped turn stops waiting at once, whatever the tool is doing;
 * - a tool that reads a mailbox over the network gets ten seconds (a
 *   search, ten to look and a moment to hand over what it found). Past that
 *   the model is told so and answers with what it has;
 * - a mailbox that was late twice in a turn is not asked again in that turn.
 *
 * The tool itself may still finish in the background: what is given up here is
 * the waiting. Its request is closed where it has one.
 */

/** Candide, 28 December 2026: nothing stays blocked when the mail takes more
 *  than ten seconds. */
export const MAIL_WAIT_MS = 10_000;

/** A search keeps its own ten seconds and then hands over what it found
 *  (tools/email/service.py, SEARCH_SECONDS + FETCH_SECONDS). The wait is a
 *  little longer than that, or the partial answer would be thrown away. */
export const SEARCH_WAIT_MS = 14_000;

/** Late answers after which the turn leaves the mailboxes alone. */
export const MAIL_LATE_MAX = 2;

/** The mail tools that ask the mail server itself, as opposed to the header
 *  store kept on the household's own disk. */
const LIVE_MAIL = new Set([
  "email__search",
  "email__get_message",
  "email__get_by_id",
  "email__get_attachment",
  "email__list_folders",
]);

export const isLiveMail = (name: string): boolean => LIVE_MAIL.has(name);

/** Shared across a turn's rounds. */
export interface MailPatience {
  mailLate?: number;
}

const INSTEAD =
  "Go on without it: use what you already have, the garden, or email__exchanges, which does not wait for the mail server. " +
  "In your answer, say plainly that the mailbox did not answer in time; do not conclude that a message does not exist.";

export const MAIL_LATE_TEXT =
  `Not finished: the mailbox did not answer in time. ` +
  `If you try again, make it narrower: one account, one folder, a sender or dates. ${INSTEAD}`;

export const MAIL_LEFT_ALONE_TEXT = `Not run: the mailbox was too slow ${MAIL_LATE_MAX === 2 ? "twice" : "several times"} in this turn. ${INSTEAD}`;

export const STOPPED_TEXT = "Not finished: the turn was stopped.";

export function mailLeftAlone(name: string, turn: MailPatience | undefined): boolean {
  return isLiveMail(name) && (turn?.mailLate ?? 0) >= MAIL_LATE_MAX;
}

/** An answer the mail tool gave without having heard from every mailbox. */
export function noteMailAnswer(name: string, data: unknown, turn: MailPatience | undefined): void {
  if (turn && name === "email__search" && data && typeof data === "object" && "unanswered" in data) {
    turn.mailLate = (turn.mailLate ?? 0) + 1;
  }
}

/** Run a tool, and wait for it no longer than the turn lasts, nor than a mail
 *  tool may take. `run` gets a signal that fires when the wait is over. */
export async function waitForTool<T>(
  name: string,
  run: (signal: AbortSignal) => Promise<T>,
  opts: { signal?: AbortSignal; turn?: MailPatience; mailWaitMs?: number } = {},
): Promise<T | { text: string; isError: boolean }> {
  if (opts.signal?.aborted) return { text: STOPPED_TEXT, isError: true };
  const over = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onStop: (() => void) | undefined;
  const givenUp = new Promise<{ text: string; isError: boolean }>((resolve) => {
    onStop = () => { resolve({ text: STOPPED_TEXT, isError: true }); over.abort(); };
    opts.signal?.addEventListener("abort", onStop, { once: true });
    if (isLiveMail(name)) {
      timer = setTimeout(() => {
        if (opts.turn) opts.turn.mailLate = (opts.turn.mailLate ?? 0) + 1;
        resolve({ text: MAIL_LATE_TEXT, isError: true });
        over.abort();
      }, opts.mailWaitMs ?? (name === "email__search" ? SEARCH_WAIT_MS : MAIL_WAIT_MS));
    }
  });
  try {
    const running = run(over.signal);
    running.catch(() => {}); // given up on: its failure is nobody's any more
    return await Promise.race([running, givenUp]);
  } finally {
    clearTimeout(timer);
    if (onStop) opts.signal?.removeEventListener("abort", onStop);
  }
}
