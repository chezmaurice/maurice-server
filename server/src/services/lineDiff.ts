/** What changed from one text to another, line by line, as it is shown. */
export type Line = [sign: "+" | "-" | " " | "…", text: string];
const AROUND = 2, CELLS = 4_000_000, WIDE = 400, SHOWN = 1_500;

export function lineDiff(was: string, now: string): { plus: number; minus: number; lines: Line[] } {
  const split = (t: string) => (t ? t.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n") : []);
  const a = split(was), b = split(now), all: Line[] = [];
  let i = 0, x = a.length, y = b.length;
  while (i < x && i < y && a[i] === b[i]) all.push([" ", a[i++]!]);
  const tail: Line[] = [];
  while (x > i && y > i && a[x - 1] === b[y - 1]) { tail.unshift([" ", a[--x]!]); y--; }
  const n = x - i, m = y - i;
  if (n * m > CELLS) { for (let k = i; k < x; k++) all.push(["-", a[k]!]); for (let k = i; k < y; k++) all.push(["+", b[k]!]); }
  else {
    // The longest run of lines they share.
    const w = m + 1, t = new Uint32Array((n + 1) * w);
    for (let p = n - 1; p >= 0; p--) for (let q = m - 1; q >= 0; q--) t[p * w + q] = a[i + p] === b[i + q] ? t[(p + 1) * w + q + 1]! + 1 : Math.max(t[(p + 1) * w + q]!, t[p * w + q + 1]!);
    let p = 0, q = 0;
    while (p < n || q < m) {
      if (p < n && q < m && a[i + p] === b[i + q]) { all.push([" ", a[i + p]!]); p++; q++; }
      else if (p < n && (q >= m || t[(p + 1) * w + q]! >= t[p * w + q + 1]!)) all.push(["-", a[i + p++]!]);
      else all.push(["+", b[i + q++]!]);
    }
  }
  all.push(...tail);
  const near = new Uint8Array(all.length);
  all.forEach(([s], k) => { if (s !== " ") for (let j = Math.max(0, k - AROUND); j <= Math.min(all.length - 1, k + AROUND); j++) near[j] = 1; });
  const lines: Line[] = [];
  all.forEach(([s, text], k) => { if (near[k]) lines.push([s, text.length > WIDE ? text.slice(0, WIDE) + "…" : text]); else if (lines.at(-1)?.[0] !== "…") lines.push(["…", ""]); });
  return { plus: all.filter((l) => l[0] === "+").length, minus: all.filter((l) => l[0] === "-").length,
    lines: lines.length > SHOWN ? [...lines.slice(0, SHOWN), ["…", `${lines.length - SHOWN}`]] : lines };
}
