// Room broadcast bus.
//
// Decouples request handlers from the Bun.serve WebSocket server: index.ts
// registers a publisher (server.publish) once the socket server exists, and
// route/service code calls publishToRoom() without importing the server (which
// would be circular). Each room is a pub/sub topic; participants' sockets
// subscribe to it, so an authored message or Maurice's reply fans out live.

type Publisher = (topic: string, data: string) => void;

let publisher: Publisher | null = null;

export function setRoomPublisher(p: Publisher): void {
  publisher = p;
}

export function roomTopic(conversationId: string): string {
  return `room:${conversationId}`;
}

/** Per-user channel — a member's global socket subscribes to this regardless of
 *  which room is open, so they learn about new conversations + activity. */
export function userTopic(userId: string): string {
  return `user:${userId}`;
}

/** Fan an event out to every socket subscribed to this room. No-op until the
 *  WebSocket server has registered its publisher. */
export function publishToRoom(conversationId: string, event: unknown): void {
  if (!publisher) return;
  publisher(roomTopic(conversationId), JSON.stringify(event));
}

/** Send an event to a specific user's global socket(s). */
export function publishToUser(userId: string, event: unknown): void {
  if (!publisher) return;
  publisher(userTopic(userId), JSON.stringify(event));
}

// Whether a user currently has a live socket — drives "push only when offline".
let subscriberCount: ((topic: string) => number) | null = null;
export function setSubscriberCount(fn: (topic: string) => number): void {
  subscriberCount = fn;
}
export function userHasSocket(userId: string): boolean {
  return subscriberCount ? subscriberCount(userTopic(userId)) > 0 : false;
}

// Ending a member's listening on a room. A socket subscribed while its member
// was in the room; once they leave or are removed, what is said there is no
// longer theirs to hear. index.ts, which holds the sockets, registers how.
type RoomCloser = (conversationId: string, userId: string) => number;
let roomCloser: RoomCloser | null = null;
export function setRoomCloser(fn: RoomCloser): void {
  roomCloser = fn;
}
/** Close every socket `userId` holds on this room. Returns how many. */
export function closeRoomSockets(conversationId: string, userId: string): number {
  return roomCloser ? roomCloser(conversationId, userId) : 0;
}

// Ending the listening of a session that is over. A live socket was opened
// with a session or a token; when that is closed — signed out, closed from
// another device, the PIN changed, the member removed, the token revoked — the
// socket has nothing left to stand on. index.ts, which holds the sockets,
// registers how to look at each one again; whoever ends a session calls
// `sweepLiveSockets()` right after.
type SocketSweeper = () => number;
let socketSweeper: SocketSweeper | null = null;
export function setSocketSweeper(fn: SocketSweeper): void {
  socketSweeper = fn;
}
/** Close every live socket whose session or token no longer stands. Returns
 *  how many. A no-op until the socket server has registered. */
export function sweepLiveSockets(): number {
  return socketSweeper ? socketSweeper() : 0;
}
