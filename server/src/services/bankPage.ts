/** The page of the bank screen (bankScreen.ts): its data inside, no address to
 *  reach. A click on a document posts `{ open: { id, pdf } }` to the app. */
import { randomBytes } from "node:crypto";
import type { Bank } from "./bankScreen";
import { bankTexts } from "./bankTexts";

export interface Colours { bg?: string; ink?: string; accent?: string }
const colour = (v: string | undefined, or: string) => (v && /^[0-9a-f]{6}$/i.test(v) ? `#${v}` : or);

const CSS = `
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.4 -apple-system,system-ui,sans-serif;-webkit-text-size-adjust:100%}
:root{--soft:color-mix(in srgb,var(--ink) 65%,var(--bg));--rule:color-mix(in srgb,var(--ink) 12%,var(--bg));--fill:color-mix(in srgb,var(--ink) 6%,var(--bg));--link:color-mix(in srgb,var(--accent) 70%,var(--ink))}
main{max-width:860px;margin:0 auto;padding:18px 18px 60px}
h1{font:400 20px/1.3 ui-serif,Georgia,serif;margin:0 0 4px}.quiet{color:var(--soft);font-size:12px;margin:0 0 4px}
nav{position:sticky;top:0;background:var(--bg);padding:10px 0;display:flex;flex-wrap:wrap;gap:6px;z-index:1;border-bottom:1px solid var(--rule)}
@media(max-width:600px){nav{position:static}}
button{font:inherit;color:inherit;background:none;border:0;padding:0;text-align:left;cursor:pointer}
nav button{padding:6px 11px;border-radius:15px;background:var(--fill);font-size:13px}nav button[aria-pressed=true]{background:var(--ink);color:var(--bg)}
input{font:inherit;font-size:16px;color:inherit;background:var(--fill);border:0;border-radius:15px;padding:4px 12px;flex:1 1 130px;min-width:0}
:focus-visible{outline:2px solid var(--link);outline-offset:2px}
h2{font:600 13px/1.4 -apple-system,system-ui,sans-serif;margin:24px 0 2px;display:flex;justify-content:space-between;gap:12px}h2 span:last-child{font-weight:400;color:var(--soft);font-variant-numeric:tabular-nums}
.row{display:grid;grid-template-columns:3.6em minmax(0,1fr) auto;gap:2px 10px;padding:10px 0;border-bottom:1px solid var(--rule)}
.day{color:var(--soft);font-variant-numeric:tabular-nums}.party{overflow-wrap:anywhere}.sum{font-variant-numeric:tabular-nums;white-space:nowrap}
.more{grid-column:2/4;font-size:13px;color:var(--soft);overflow-wrap:anywhere}.doc{display:block;color:var(--link);padding:3px 0}.doc:hover{text-decoration:underline}
.miss{color:var(--ink);font-weight:600}
`;
const JS = `
const D=JSON.parse(document.getElementById("data").textContent),T=D.t,$=(t,c,x)=>{const e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e};
const say=(s,v)=>s.replace(/\\{(\\w)\\}/g,(_,k)=>v[k]);
const money=(n,c)=>new Intl.NumberFormat(D.locale,{style:"currency",currency:c||"EUR"}).format(n/100);
const at=d=>new Date(d+"T12:00:00"),day=d=>at(d).toLocaleDateString(D.locale,{day:"2-digit",month:"2-digit"}),full=d=>at(d).toLocaleDateString(D.locale,{day:"numeric",month:"short",year:"numeric"});
const plain=s=>s.normalize("NFD").replace(/[\\u0300-\\u036f]/g,"").toLowerCase();
const open=p=>{const w=window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.maurice;if(w)w.postMessage({open:{id:p.id,pdf:p.pdf}})};
const doc=p=>{const b=$("button","doc",p.title+(p.date?" · "+full(p.date):""));b.type="button";b.onclick=()=>open(p);return b};
const mark={matched:"✓",proposed:"?",missing:"!",none:"–"};
const text=new Map(D.rows.map(r=>[r,plain([r.party,r.note,(Math.abs(r.amount)/100).toFixed(2),(Math.abs(r.amount)/100).toFixed(2).replace(".",","),...r.papers.map(p=>p.title)].join(" "))]));
let tab="all",q="";const out=document.getElementById("out"),nav=document.getElementById("tabs");
function row(r){const e=$("div","row");e.append($("span","day",day(r.date)),$("span","party",r.party),$("span","sum",money(r.amount)));
 const m=$("div","more");m.append($("div","",[T[r.source],r.paypal&&T.paypal,r.pending&&T.pending,r.note].filter(Boolean).join(" · ")));
 const why=r.why==="card"?T.settled:r.why==="gap"&&!r.gap?"":r.why&&T[r.why]?say(T[r.why],{x:money(Math.abs(r.gap))}):"";
 const s=$("div",r.state==="missing"||r.state==="proposed"?"miss":"",mark[r.state]+" "+(r.state==="none"&&why?why:T[r.state]));m.append(s);
 if(r.state!=="none"&&why)m.append($("div","",why));for(const p of r.papers)m.append(doc(p));e.append(m);return e}
function draw(){out.replaceChildren();const f=plain(q.trim());
 if(tab==="unpaid"){out.append($("p","quiet",T.unpaid_hint));const l=D.unpaid.filter(u=>!f||plain(u.title).includes(f));
  for(const u of l){const e=$("div","row"),b=doc({...u,date:null});e.append($("span","day",u.date?day(u.date):""),b,$("span","sum",money(u.total,u.currency)));if(u.due)e.append($("div","more",say(T.due,{d:full(u.due)})));out.append(e)}
  if(!l.length)out.append($("p","quiet",T.nothing));return}
 const l=D.rows.filter(r=>(tab==="all"||r.state===tab)&&(!f||text.get(r).includes(f)));let month="";
 for(const r of l){const m=r.date.slice(0,7);if(m!==month){month=m;const h=$("h2"),n=l.filter(x=>x.date.startsWith(m)&&x.why!=="card").reduce((s,x)=>s+x.amount,0);h.append($("span","",at(m+"-01").toLocaleDateString(D.locale,{month:"long",year:"numeric"})),$("span","",money(n)));out.append(h)}out.append(row(r))}
 if(!l.length)out.append($("p","quiet",T.nothing))}
for(const k of ["all","missing","proposed","matched","none","unpaid"]){const n=k==="all"?D.rows.length:k==="unpaid"?D.unpaid.length:D.rows.filter(r=>r.state===k).length;
 const b=$("button","",T[k]+" "+n);b.type="button";b.setAttribute("aria-pressed",String(k===tab));b.onclick=()=>{tab=k;for(const x of nav.querySelectorAll("button"))x.setAttribute("aria-pressed",String(x===b));draw();scrollTo(0,0)};nav.append(b)}
const i=$("input");i.type="search";i.placeholder=T.search;i.setAttribute("aria-label",T.search);i.oninput=()=>{q=i.value;draw()};nav.append(i);
const due=D.rows.filter(r=>r.state!=="none");document.getElementById("sum").textContent=say(T.summary,{n:due.filter(r=>r.state==="matched").length,m:due.length});
document.getElementById("from").textContent=T.sources+" : "+D.sources.map(s=>T[s.kind]+" "+full(s.from)+" – "+full(s.to)).join(" ; ");
for(const d of D.doubtful)document.getElementById("from").after($("p","quiet miss",say(T.doubtful,{d:full(d.from)+" – "+full(d.to)})));
draw();
`;

export function bankPage(bank: Bank, locale: string, c: Colours): { html: string; policy: string } {
  const t = bankTexts(locale), nonce = randomBytes(16).toString("base64");
  const policy = `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`;
  const data = JSON.stringify({ ...bank, t, locale }).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  const vars = `:root{--bg:${colour(c.bg, "#fbf8f1")};--ink:${colour(c.ink, "#262320")};--accent:${colour(c.accent, "#2f6fb0")}}`;
  // The policy is in the page as well: an app shows it from its text, without the header.
  return {
    policy,
    html: `<!doctype html><html lang="${locale.slice(0, 2)}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${t.title}</title><style nonce="${nonce}">${vars}${CSS}</style></head>`
      + `<body><main><h1 id="sum"></h1><p class="quiet" id="from"></p><nav id="tabs"></nav><div id="out"></div></main><script type="application/json" id="data">${data}</script><script nonce="${nonce}">${JS}</script></body></html>`,
  };
}
