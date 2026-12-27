// What stops an action's process from within, on a thread of its own: the
// program and SQLite hold the main one, and may hold it for good. The limits
// they are each given do not count everything (files SQLite keeps in memory,
// the copies made in passing); this looks at the whole process, as the system
// sees it. It answers for the time too, should the server be too busy to.
declare const self: { onmessage: ((e: { data: { memory: number; ms: number } }) => void) | null; postMessage(m: unknown): void };

self.onmessage = ({ data: { memory, ms } }) => {
  const stop = () => process.kill(process.pid, "SIGKILL");
  setInterval(() => { if (process.memoryUsage().rss > memory) stop(); }, 20);
  setTimeout(stop, ms);
  self.postMessage("watching");
};
