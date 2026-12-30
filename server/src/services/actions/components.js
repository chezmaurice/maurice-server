// Maurice's components for an action's view, and the little of MCP Apps
// (2026-01-26) a view needs. Put at the head of every view by the server.
//
//   maurice.onResult((data, result) => …)   the action's structuredContent
//   maurice.run("other action", { … })        runs an action of the project: its structuredContent
//   maurice.callTool("open_document", { id })
//   maurice.openLink("https://…")             opens in the browser, outside the view, once the member agrees. Call it from
//                                             a press. Gives back whether it was opened. <a href="https://…"> does the same
//
//   <mc-row>       its children side by side, as many as fit
//   <mc-figure>    .value = { label, value, type, currency, note, tone }
//   <mc-table>     .value = { title, columns: [{ key, label, type, signed }], rows, first, empty, search, sortable, sort: { key, down }, select }
//                  a text may be { text, note }: a second, smaller line. signed: an amount above zero is green.
//                  search: a field that filters the rows. sortable: a press on a column's name sorts by it.
//                  select: { actions: [{ label, main, onPress(rows) }] }: a box on each line, the buttons act on those ticked
//   <mc-document>  .value = { id, title, note }
//   <mc-field>     .value = { label, type, value, options: [{ value, label }], placeholder, note, onChange(value) }
//                  type: text | long | number | money | date | choice | check; .current is what it holds,
//                  and throws when that is no number: said under the button, if read in its onPress
//   <mc-button>    .value = { label, main, onPress() }   busy while onPress runs; what it throws is said under it
//   <mc-form>      .value = { fields: [{ name, required, …as mc-field }], submit, onSubmit({ name: value }) }
//                  emptied once onSubmit is done; what it throws is said under the button
//   <mc-chart>     .value = { title, kind: bars | line | donut, type, currency, x: { key, label, type }, series: [{ key, label }],
//                  rows, stacked, horizontal, limit: { value, label }, note, empty }   its figures are a press away
//
// type: text | number | money | date | month | status | document | button | check. Money is in cents, a month is AAAA-MM.
// A button in a table: { label, onPress }, or a list of them. A box to tick: { value, onChange(value) }.
// For a drawing of one's own: D3, by a script tag whose src is "maurice:d3"; the colours var(--series-1) to var(--series-8), and
// maurice.format(value, type, currency).
// tone: good | warn | bad | none; always beside words, never colour alone.
(() => {
  "use strict";
  const WORDS = { en: ["Show {n} more", "Nothing here.", "Open", "not understood", "Figures", "Chart", "Others", "to be filled in", "{n} selected", "Search", "Select all", "Select"], fr: ["Afficher {n} de plus", "Rien ici.", "Ouvrir", "illisible", "Chiffres", "Graphique", "Autres", "à remplir", "{n} sélection(s)", "Rechercher", "Tout sélectionner", "Sélectionner"], it: ["Mostra altri {n}", "Niente qui.", "Apri", "non leggibile", "Cifre", "Grafico", "Altri", "da compilare", "{n} selezionati", "Cerca", "Seleziona tutto", "Seleziona"], de: ["{n} weitere anzeigen", "Hier ist nichts.", "Öffnen", "nicht lesbar", "Zahlen", "Diagramm", "Andere", "bitte ausfüllen", "{n} ausgewählt", "Suchen", "Alle auswählen", "Auswählen"], es: ["Mostrar {n} más", "Nada aquí.", "Abrir", "ilegible", "Cifras", "Gráfico", "Otros", "por rellenar", "{n} seleccionados", "Buscar", "Seleccionar todo", "Seleccionar"], pt: ["Mostrar mais {n}", "Nada aqui.", "Abrir", "ilegível", "Números", "Gráfico", "Outros", "a preencher", "{n} selecionados", "Procurar", "Selecionar tudo", "Selecionar"], nl: ["Nog {n} tonen", "Niets hier.", "Openen", "onleesbaar", "Cijfers", "Grafiek", "Overige", "in te vullen", "{n} geselecteerd", "Zoeken", "Alles selecteren", "Selecteren"] };
  let full = false, locale = "en", waiting = new Map(), n = 0, last = null;
  const listeners = [], drawn = new Set();
  const words = () => WORDS[locale.slice(0, 2)] || WORDS.en;
  const post = (m) => parent.postMessage({ jsonrpc: "2.0", ...m }, "*");
  const ask = (method, params) => new Promise((ok, no) => { waiting.set(++n, [ok, no]); post({ id: n, method, params }); });

  // Told apart by those who see colours differently, in this order; one set for each theme.
  const SERIES = { light: ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"], dark: ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263"] };
  const series = (theme) => SERIES[theme].forEach((c, i) => document.documentElement.style.setProperty(`--series-${i + 1}`, c));
  series("light");

  function context(c) {
    if (!c) return;
    const root = document.documentElement;
    // A screen has the whole pane, and scrolls in it.
    if (c.displayMode) { full = c.displayMode === "fullscreen"; root.classList.toggle("full", full); }
    if (c.locale) { locale = c.locale; root.lang = locale.slice(0, 2); }
    if (c.theme) { root.style.colorScheme = c.theme; series(c.theme === "dark" ? "dark" : "light"); }
    for (const [k, v] of Object.entries((c.styles && c.styles.variables) || {})) if (/^--[\w-]+$/.test(k) && v) root.style.setProperty(k, v);
    for (const e of drawn) e.draw();
  }
  const hear = (f) => { try { f(last.structuredContent || {}, last); } catch (e) { console.error(e); post({ method: "notifications/message", params: { level: "error", data: String(e && e.stack || e) } }); } };
  addEventListener("message", (e) => {
    if (e.source !== parent) return;
    const m = e.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (m.method === "ui/notifications/tool-result") { last = m.params; listeners.forEach(hear); }
    else if (m.method === "ui/notifications/host-context-changed") context(m.params);
    else if (m.method && m.id !== undefined) post({ id: m.id, result: {} });
    else if (waiting.has(m.id)) { const [ok, no] = waiting.get(m.id); waiting.delete(m.id); m.error ? no(new Error(m.error.message)) : ok(m.result); }
  });

  window.maurice = {
    onResult(f) { listeners.push(f); if (last) hear(f); },
    callTool: (name, args) => ask("tools/call", { name, arguments: args || {} }),
    /** By its name, as ACTION.md gives it, or by its slug. */
    async run(name, input) {
      const slug = String(name).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 48);
      const r = await ask("tools/call", { name: slug, arguments: input || {} });
      if (r.isError) throw new Error((r.content || []).map((c) => c.text).filter(Boolean).join("\n") || "?");
      return r.structuredContent || {};
    },
    /** The app opens it, not the view, which reaches no address. */
    async openLink(url) { const r = await ask("ui/open-link", { url: String(url) }); return !(r && r.isError); },
    format: (v, type, currency) => text(v, type, currency),
    get locale() { return locale; },
    get full() { return full; },
  };

  // An ordinary link would lead nowhere: it is asked of the app.
  addEventListener("click", (e) => {
    const a = e.target instanceof Element && e.target.closest("a[href]");
    if (!a || e.defaultPrevented || !/^(https?|mailto):$/.test(a.protocol)) return;
    e.preventDefault();
    window.maurice.openLink(a.href).catch((x) => console.error(x));
  });

  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined && text !== null) e.textContent = text; return e; };
  const day = (v) => { const d = new Date(`${String(v).slice(0, 10)}T12:00:00`); return isNaN(d) ? String(v ?? "") : d.toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" }); };
  function text(v, type, currency) {
    if (v === null || v === undefined || v === "") return "";
    if (type === "money" && Number.isFinite(v)) return new Intl.NumberFormat(locale, { style: "currency", currency: currency || "EUR" }).format(v / 100);
    if (type === "number" && Number.isFinite(v)) return new Intl.NumberFormat(locale).format(v);
    if (type === "month" && /^\d{4}-\d\d/.test(v)) return new Date(`${v.slice(0, 7)}-15T12:00:00`).toLocaleDateString(locale, { month: "long", year: "numeric" });
    return type === "date" ? day(v) : String(v);
  }
  // Drawn, not written: the fonts of a view do not all have the signs.
  const MARK = { good: "M2 7.5 5.5 11 12 3.5", warn: "M7 1.5V8.5M7 11.7V12", bad: "M3 3 11 11M11 3 3 11" }, WAY = { up: "M2.5 9 7 4.5 11.5 9", down: "M2.5 5 7 9.5 11.5 5" };
  function mark(tone) {
    const at = (tag, o) => { const e = document.createElementNS("http://www.w3.org/2000/svg", tag); for (const k in o) e.setAttribute(k, o[k]); return e; };
    const g = at("svg", { viewBox: "0 0 14 14", class: "mark", "aria-hidden": "true" });
    g.append(at("path", { d: MARK[tone] || WAY[tone], fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round" }));
    return g;
  }
  const status = (v) => { const s = typeof v === "object" && v ? v : { text: v }; const e = el("span", `status ${MARK[s.tone] ? s.tone : ""}`); if (MARK[s.tone]) e.append(mark(s.tone)); e.append(el("span", "", s.text)); return e; };
  function piece(d) {
    const b = el("button", "piece", d.title || words()[2]);
    b.type = "button";
    b.onclick = async () => { b.disabled = true; try { await window.maurice.callTool("open_document", { id: d.id }); } catch (e) { console.error(e); } b.disabled = false; };
    return b;
  }
  function press(b) {
    const box = el("span", "press"), e = el("button", b.main ? "do main" : "do", b.label), said = el("span", "soft wrong");
    e.type = "button"; said.setAttribute("role", "status"); box.append(e, said);
    e.onclick = async () => { e.disabled = true; said.textContent = ""; try { await (b.onPress && b.onPress()); } catch (x) { console.error(x); said.textContent = x && x.message || String(x); } e.disabled = false; };
    return box;
  }
  /** Ticked at once, and put back if what it asks for fails. */
  function tick(b, c) {
    const box = el("label", "press"), line = el("span", "tick"), f = el("input"), said = el("span", "soft wrong");
    f.type = "checkbox"; f.checked = b.value === true; f.setAttribute("aria-label", b.label || c.label || ""); said.setAttribute("role", "status");
    line.append(f, el("span", "tag", b.label || c.label)); box.append(line, said);
    f.onchange = async () => { f.disabled = true; said.textContent = ""; try { await (b.onChange && b.onChange(f.checked)); } catch (x) { console.error(x); f.checked = !f.checked; said.textContent = x && x.message || String(x); } f.disabled = false; };
    return box;
  }
  function cell(v, c) {
    if (c.type === "check") return v && typeof v === "object" ? tick(v, c) : el("span");
    if (c.type === "button") { const e = el("span", "presses"); for (const b of [v].flat().filter((b) => b && b.label)) e.append(press(b)); return e; }
    if (c.type === "document") { const e = el("span", "pieces"); for (const d of [v].flat().filter((d) => d && d.id)) e.append(piece(d)); return e; }
    if (v && typeof v === "object" && (!c.type || c.type === "text")) { const e = el("span", "two"); e.append(el("span", "", v.text)); if (v.note) e.append(el("span", "soft", v.note)); return e; }
    return c.type === "status" ? status(v) : el("span", c.signed && v > 0 ? "plus" : "", text(v, c.type, c.currency));
  }

  const CSS = `
    :host{display:block;font:15px/1.4 -apple-system,system-ui,sans-serif;color:var(--color-text-primary,CanvasText)}
    *{box-sizing:border-box}.soft{color:var(--color-text-secondary,GrayText);font-size:13px}
    button{font:inherit;color:inherit;background:none;border:0;padding:0;text-align:left;cursor:pointer}
    :focus-visible{outline:2px solid var(--color-text-info,Highlight);outline-offset:2px;border-radius:4px}
    .piece{color:var(--color-text-info,LinkText);overflow-wrap:anywhere;display:block;padding:2px 0}@media(hover:hover){.piece:hover{text-decoration:underline}}.piece:disabled{opacity:.5}
    .do{padding:6px 13px;border-radius:15px;font-size:14px;background:var(--color-background-secondary,color-mix(in srgb,CanvasText 6%,Canvas))}.do.main{background:var(--color-text-info,Highlight);color:var(--color-background-primary,Canvas)}.do:disabled{opacity:.5}
    .presses{display:flex;flex-wrap:wrap;gap:6px}.press{display:inline-flex;flex-direction:column;align-items:flex-start;gap:3px}.wrong:empty{display:none}.tick{display:flex;gap:7px;align-items:center}.tick input{width:18px;height:18px;margin:0;flex:none}.tag{display:none}
    .two{display:flex;flex-direction:column}.two>:first-child{font-weight:500}.plus{color:var(--color-text-success,#1a7f45)}
    .status{display:inline-flex;gap:5px;align-items:baseline}.mark{flex:none;width:.72em;height:.72em}.good .mark{color:var(--color-text-success,#1a7f45)}.warn .mark{color:var(--color-text-warning,#a65f00)}.bad .mark{color:var(--color-text-danger,#b3382c)}`;
  class Part extends HTMLElement {
    #value = null;
    constructor() { super(); this.attachShadow({ mode: "open" }); }
    get value() { return this.#value; }
    set value(v) { this.#value = v; this.draw(); }
    connectedCallback() { drawn.add(this); this.draw(); }
    disconnectedCallback() { drawn.delete(this); }
    draw() {
      this.classList.toggle("full", full);
      this.shadowRoot.replaceChildren(el("style", "", CSS + (this.constructor.css || "")));
      if (this.#value && typeof this.#value === "object") this.shadowRoot.append(...this.parts(this.#value));
    }
  }
  customElements.define("mc-figure", class extends Part {
    static css = `:host{flex:1 1 130px;min-width:0;padding:10px 12px;border-radius:10px;background:var(--color-background-secondary,color-mix(in srgb,CanvasText 6%,Canvas))}.big{font:400 24px/1.25 ui-serif,Georgia,serif;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}`;
    parts(v) {
      const out = [el("div", "soft", v.label), v.tone && v.tone !== "none" ? status({ tone: v.tone, text: text(v.value, v.type, v.currency) }) : el("div", "", text(v.value, v.type, v.currency))];
      out[1].classList.add("big");
      if (v.note) out.push(el("div", "soft", v.note));
      return out;
    }
  });
  customElements.define("mc-document", class extends Part {
    parts(v) { return [piece(v), ...(v.note ? [el("div", "soft", v.note)] : [])]; }
  });
  customElements.define("mc-button", class extends Part {
    static css = ":host{display:inline-block}";
    parts(v) { return [press(v)]; }
  });
  // What people type for an amount, 1.234,56 or 1,234.56, in cents.
  const cents = (s) => { if (/[^\d\s.,'’€$£-]/.test(s.replace(/EUR/i, ""))) return null; const t = s.replace(/[^\d,.-]/g, ""), m = /^(-?)([\d.,]*?)(?:[.,](\d{1,2}))?$/.exec(t); if (!m || !/\d/.test(t)) return null; return (m[1] ? -1 : 1) * (Number(m[2].replace(/\D/g, "") || 0) * 100 + Number((m[3] || "0").padEnd(2, "0"))); };
  customElements.define("mc-field", class extends Part {
    static css = `
      :host{flex:1 1 160px;min-width:0;margin:0 0 10px}label{display:block}label.check{display:flex;gap:8px;align-items:center}
      input,select,textarea{box-sizing:border-box;min-width:0;max-width:100%;min-height:38px;-webkit-appearance:none;appearance:none;font:inherit;font-size:16px;color:inherit;width:100%;margin-top:3px;padding:7px 9px;border-radius:8px;border:1px solid var(--color-border-primary,color-mix(in srgb,CanvasText 14%,Canvas));background:var(--color-background-primary,Canvas)}
      textarea{min-height:76px;resize:vertical}input[type=checkbox]{-webkit-appearance:auto;appearance:auto;width:auto;min-height:0;margin:0}input[aria-invalid=true]{border-color:var(--color-text-danger,#b3261e)}input::-webkit-date-and-time-value{text-align:left}input[data-empty=true]::-webkit-datetime-edit{opacity:.35}`;
    #held; #wrong = false;
    /** Text, a number, cents, AAAA-MM-JJ, or true and false; null when there is nothing. */
    get current() { if (this.#wrong) throw new Error(`${this.value.label || ""} : ${words()[3]}`); return this.#held ?? null; }
    set value(v) { this.#wrong = false; this.#held = v && v.value; super.value = v; }
    get value() { return super.value; }
    parts(v) {
      const kind = v.type || "text", box = el("label", kind === "check" ? "check" : ""), name = el("span", kind === "check" ? "" : "soft", v.label), now = this.#held;
      const f = el(kind === "choice" ? "select" : kind === "long" ? "textarea" : "input");
      if (kind === "choice") for (const o of [{ value: "", label: v.placeholder || "—" }, ...(v.options || [])]) { const e = el("option", "", o.label ?? o.value); e.value = String(o.value); f.append(e); }
      else if (kind === "check") f.type = "checkbox"; else if (kind === "date") f.type = "date"; else if (kind !== "long") { f.type = "text"; if (kind !== "text") f.inputMode = "decimal"; }
      if (kind !== "choice" && v.placeholder) f.placeholder = v.placeholder;
      if (kind === "check") f.checked = now === true;
      else f.value = now === null || now === undefined ? "" : kind === "money" ? (now / 100).toLocaleString(locale, { minimumFractionDigits: 2, useGrouping: false }) : String(now);
      const read = () => kind === "check" ? f.checked : f.value.trim() === "" ? null : kind === "money" ? cents(f.value) : kind === "number" ? (Number.isFinite(Number(f.value.replace(",", "."))) ? Number(f.value.replace(",", ".")) : null) : kind === "choice" ? ((v.options || []).find((o) => String(o.value) === f.value) || {}).value ?? null : f.value;
      const bare = () => { if (kind === "date") f.dataset.empty = f.value === ""; };
      bare();
      const take = () => { bare(); this.#held = read(); this.#wrong = (kind === "money" || kind === "number") && this.#held === null && f.value.trim() !== ""; f.setAttribute("aria-invalid", this.#wrong); };
      f.oninput = take;
      f.onchange = () => { take(); if (v.onChange && !this.#wrong) v.onChange(this.#held); };
      kind === "check" ? box.append(f, name) : box.append(name, f);
      return [box, ...(v.note ? [el("div", "soft", v.note)] : [])];
    }
  });
  customElements.define("mc-row", class extends HTMLElement {
    connectedCallback() { Object.assign(this.style, { display: "flex", flexWrap: "wrap", gap: "8px", margin: "0 0 12px" }); }
  });
  customElements.define("mc-table", class extends Part {
    static css = `
      :host{margin:0 0 14px;container-type:inline-size}h3{font:600 14px/1.4 inherit;margin:0 0 4px;font-size:14px}
      table{width:100%;border-collapse:collapse}th{font-size:12px;font-weight:500;text-align:left;color:var(--color-text-secondary,GrayText)}
      th,td{padding:7px 10px 7px 0;vertical-align:top;border-bottom:1px solid var(--color-border-primary,color-mix(in srgb,CanvasText 14%,Canvas));overflow-wrap:break-word}
      .right{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}th.right{padding-left:10px}td.right{padding-left:10px}.right{padding-right:18px}th:last-child,td:last-child{padding-right:0}.date{white-space:nowrap}.piece{min-width:110px}
      .more{margin-top:8px;padding:5px 11px;border-radius:14px;font-size:13px;background:var(--color-background-secondary,color-mix(in srgb,CanvasText 6%,Canvas))}
      .bar{display:flex;flex-wrap:wrap;gap:8px 14px;align-items:center;min-height:36px;margin:0 0 6px}.find{font:inherit;font-size:14px;color:inherit;width:min(280px,100%);padding:6px 11px;border-radius:9px;border:1px solid var(--color-border-primary,color-mix(in srgb,CanvasText 14%,Canvas));background:var(--color-background-primary,Canvas)}
      .chosen{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.by{font-weight:500;white-space:nowrap}.by .mark{margin-left:5px}.box{width:30px}td .good{color:var(--color-text-success,#1a7f45)}td .warn{color:var(--color-text-warning,#a65f00)}td .bad{color:var(--color-text-danger,#b3382c)}.box input{width:16px;height:16px;margin:2px 0 0}
      :host(.full) .bar{position:sticky;top:0;z-index:2;margin:0;padding:6px 0;background:var(--color-background-primary,Canvas)}:host(.full) thead th{position:sticky;top:var(--bar,0);z-index:1;background:var(--color-background-primary,Canvas)}:host(.full) :is(th,td){padding-top:11px;padding-bottom:11px}
      @container (max-width:540px){
        thead{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}table,tbody{display:block}
        .tag{display:inline}td[data-label]::before{content:attr(data-label) " : "}tr{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:0 10px;padding:8px 0;border-bottom:1px solid var(--color-border-primary,color-mix(in srgb,CanvasText 14%,Canvas))}
        td,td.right{border:0;padding:0;grid-column:1/3;overflow-wrap:anywhere;font-size:13px;color:var(--color-text-secondary,GrayText)}td:empty,td:has(>span:empty){display:none}
        td.lead{grid-column:1;grid-row:1;font-size:15px;color:inherit}td.sum{grid-column:2;grid-row:1;font-size:15px;color:inherit}td.right:not(.sum){text-align:left}
        :host(.full) td{padding-top:0;padding-bottom:0}:host(.full) tr{padding:10px 0}
        tr.pick{grid-template-columns:30px minmax(0,1fr) auto}tr.pick td{grid-column:2/4}tr.pick td.box{grid-column:1;grid-row:1}tr.pick td.lead{grid-column:2}tr.pick td.sum{grid-column:3}}`;
    #shown = 0; #sort = null; #query = ""; #picked = new Set();
    set value(v) { if (!full) this.#shown = 0; this.#picked.clear(); super.value = v; }
    get value() { return super.value; }
    parts(v) {
      const columns = Array.isArray(v.columns) ? v.columns : [], rows = Array.isArray(v.rows) ? v.rows : [], step = full ? 100 : 25, first = v.first || (full ? 100 : 8), kin = (c) => ({ money: 1, number: 1, date: 2, month: 2 })[c.type], out = [];
      const text1 = columns.findIndex((c) => !c.type || c.type === "text"), lead = text1 >= 0 ? text1 : columns.findIndex((c) => c.type === "month" || c.type === "date"), sum = columns.findIndex((c) => c.type === "money" || c.type === "number");
      const cls = (c, i) => [c.type === "money" || c.type === "number" ? "right" : c.type === "date" || c.type === "month" ? "date" : "", i === lead ? "lead" : i === sum ? "sum" : ""].join(" ").trim();
      if (v.title) out.push(el("h3", "", v.title));
      if (!rows.length) return [...out, el("div", "soft", v.empty || words()[1])];
      const picked = this.#picked, order = () => this.#sort || v.sort, holder = el("div"), chosen = el("div", "chosen"), pickable = v.select && typeof v.select === "object";
      // What a cell says, to look in and to sort by.
      const said = (r, c) => { const x = r[c.key]; return x === null || x === undefined ? "" : [x].flat().map((o) => (o && typeof o === "object" ? [o.text, o.note, o.title, o.label].filter((t) => t !== null && t !== undefined).join(" ") : `${text(o, c.type, c.currency)}${c.type === "money" ? ` ${(o / 100).toFixed(2)}` : ""}`)).join(" "); };
      const fold = (t) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").toLowerCase().trim();
      const listed = () => {
        const q = fold(this.#query), o = order(), c = o && columns.find((x) => x.key === o.key);
        const some = v.search && q ? rows.filter((r) => fold(columns.map((x) => said(r, x)).join(" ")).includes(q)) : rows;
        if (!c) return some;
        const by = (r) => (kin(c) ? r[c.key] : said(r, c)), none = (x) => x === null || x === undefined || x === "";
        // What is missing comes last, whichever way.
        return [...some].sort((a, b) => { const x = by(a), y = by(b); if (none(x) || none(y)) return none(x) - none(y); return (kin(c) === 1 ? x - y : String(x).localeCompare(String(y), locale, { numeric: true })) * (o.down ? -1 : 1); });
      };
      const box = (name, on, change) => { const f = el("input"); f.type = "checkbox"; f.checked = on; f.setAttribute("aria-label", name); f.onchange = () => change(f.checked); return f; };
      const say = () => { chosen.replaceChildren(...(picked.size ? [el("span", "soft", words()[8].replace("{n}", picked.size)), ...(v.select.actions || []).map((a) => press({ label: a.label, main: a.main, onPress: () => a.onPress([...picked]) }))] : [])); };
      const fill = () => {
        const list = listed(), table = el("table"), tr = el("tr"), body = el("tbody"), thead = el("thead"), upTo = Math.max(first, this.#shown), o = order(), boxes = [];
        const every = pickable && box(words()[10], false, (on) => { for (const r of list) on ? picked.add(r) : picked.delete(r); boxes.forEach((b) => (b.checked = on)); check(); });
        const check = () => { const n = list.filter((r) => picked.has(r)).length; every.checked = n > 0 && n === list.length; every.indeterminate = n > 0 && n < list.length; say(); };
        if (pickable) { const h = el("th", "box"); h.append(every); tr.append(h); }
        columns.forEach((c, i) => {
          const h = el("th", cls(c, i), v.sortable ? undefined : c.label); h.scope = "col";
          if (v.sortable) {
            const here = o && o.key === c.key, b = el("button", "by", c.label); b.type = "button"; if (here) { b.append(mark(o.down ? "down" : "up")); h.setAttribute("aria-sort", o.down ? "descending" : "ascending"); }
            b.onclick = () => { this.#sort = { key: c.key, down: here ? !o.down : !!kin(c) }; fill(); }; h.append(b);
          }
          tr.append(h);
        });
        thead.append(tr); table.append(thead, body);
        for (const r of list.slice(0, upTo)) {
          const t = el("tr", pickable ? "pick" : "");
          if (pickable) { const d = el("td", "box"), f = box(`${words()[11]} : ${lead >= 0 ? said(r, columns[lead]) : ""}`, picked.has(r), (on) => { on ? picked.add(r) : picked.delete(r); check(); }); boxes.push(f); d.append(f); t.append(d); }
          columns.forEach((c, i) => { const d = el("td", cls(c, i)); if (i !== lead && i !== sum && kin(c) && columns.filter((o) => kin(o) === kin(c)).length > 1) d.dataset.label = c.label || ""; d.append(cell(r[c.key], c)); t.append(d); });
          body.append(t);
        }
        holder.replaceChildren(...(list.length ? [table] : [el("div", "soft", words()[1])]));
        if (pickable) check();
        if (list.length > upTo) { const b = el("button", "more", words()[0].replace("{n}", Math.min(step, list.length - upTo))); b.type = "button"; b.onclick = () => { this.#shown = upTo + step; fill(); }; holder.append(b); }
      };
      if (v.search || pickable) {
        const bar = el("div", "bar");
        if (v.search) { const f = el("input", "find"); f.type = "search"; f.placeholder = words()[9]; f.setAttribute("aria-label", words()[9]); f.value = this.#query; f.oninput = () => { this.#query = f.value; this.#shown = 0; picked.clear(); fill(); }; bar.append(f); }
        bar.append(chosen); out.push(bar);
        // The columns' names stay under it, however many lines it takes.
        if (full) new ResizeObserver(() => this.style.setProperty("--bar", `${bar.offsetHeight}px`)).observe(bar);
      }
      fill();
      return [...out, holder];
    }
  });

  customElements.define("mc-form", class extends Part {
    static css = ".fields{display:flex;flex-wrap:wrap;gap:0 8px}:host{margin:0 0 14px}";
    #made = [];
    /** Made once: a change of theme does not empty what is being typed. */
    set value(v) {
      const fields = (v && v.fields) || [], made = fields.map((f) => { const e = el("mc-field"); e.value = f; return e; }), box = el("div", "fields"), b = el("mc-button");
      const take = async () => {
        const given = {};
        fields.forEach((f, i) => { const x = made[i].current; if (f.required && (x === null || x === false)) throw new Error(`${f.label || f.name} : ${words()[7]}`); given[f.name] = x; });
        await v.onSubmit(given);
        made.forEach((e, i) => { e.value = fields[i]; });
      };
      b.value = { label: (v && v.submit) || "OK", main: true, onPress: take };
      box.append(...made);
      box.onkeydown = (e) => { if (e.key === "Enter" && !e.isComposing && e.composedPath()[0].tagName === "INPUT") b.shadowRoot.querySelector("button").click(); };
      this.#made = [box, b];
      super.value = v;
    }
    get value() { return super.value; }
    parts(v) { return [...(v.title ? [el("strong", "", v.title)] : []), ...this.#made]; }
  });

  const amount = (v) => (Number.isFinite(v) ? v : null);
  customElements.define("mc-chart", class extends Part {
    static css = `
      :host{margin:0 0 14px;min-width:0}.top{display:flex;gap:10px;align-items:baseline;justify-content:space-between;margin:0 0 6px}h3{font-size:14px;font-weight:600;margin:0}
      .flip{font-size:13px;color:var(--color-text-info,LinkText);flex:none}.legend{display:flex;flex-wrap:wrap;gap:3px 14px;margin:0 0 8px;font-size:13px}.key{display:inline-flex;gap:6px;align-items:center}
      .swatch{width:10px;height:10px;border-radius:3px;flex:none}.plot{position:relative;width:100%}.round{display:flex;flex-wrap:wrap;gap:12px 20px;align-items:center}.round .plot{width:170px;flex:none}.round .legend{flex:1 1 190px;flex-direction:column;margin:0}
      .key .n{margin-left:auto;padding-left:12px;font-variant-numeric:tabular-nums}.round .key{display:flex}`;
    #chart = null; #figures = false;
    draw() { if (this.#chart) { this.#chart.destroy(); this.#chart = null; } super.draw(); }
    parts(v) {
      const x = v.x || { key: "x" }, all = Array.isArray(v.series) ? v.series : [], rows = Array.isArray(v.rows) ? v.rows : [], type = v.type || "number";
      const title = el("h3", "", v.title), top = el("div", "top"), out = [top];
      top.append(title);
      if (!rows.length || !all.length) return [...out, el("div", "soft", v.empty || words()[1])];
      // No library, or too many series to tell apart: the figures themselves.
      const can = typeof Chart === "function" && all.length <= 8 && !(v.kind === "donut" && rows.some((r) => r[all[0].key] < 0));
      if (can) { const b = el("button", "flip", words()[this.#figures ? 5 : 4]); b.type = "button"; b.onclick = () => { this.#figures = !this.#figures; this.draw(); this.shadowRoot.querySelector(".flip").focus(); }; top.append(b); }
      if (!can || this.#figures) {
        const t = el("mc-table");
        t.value = { first: 12, columns: [{ key: x.key, label: x.label || "", type: x.type }, ...all.map((s) => ({ key: s.key, label: s.label, type, currency: v.currency }))], rows };
        out.push(t);
      } else out.push(...(v.kind === "donut" ? this.round(v, x, all[0], rows, type) : this.plain(v, x, all, rows, type)));
      if (v.note) out.push(el("div", "soft", v.note));
      return out;
    }
    key(colour, label, value) { const k = el("span", "key"), s = el("span", "swatch"); s.style.background = colour; k.append(s, el("span", "", label)); if (value) k.append(el("span", "n", value)); return k; }
    canvas(v, height, config) {
      const box = el("div", "plot"), c = el("canvas"); box.style.height = `${height}px`;
      c.setAttribute("role", "img"); c.setAttribute("aria-label", v.title || ""); box.append(c);
      // Once it is in the page, where its width is known.
      queueMicrotask(() => { if (c.isConnected && !this.#chart) this.#chart = new Chart(c, config); });
      return box;
    }
    look() {
      const css = getComputedStyle(document.documentElement), of = (n, d) => css.getPropertyValue(n).trim() || d, dark = document.documentElement.style.colorScheme === "dark";
      return { series: SERIES.light.map((_, i) => of(`--series-${i + 1}`)), ink: of("--color-text-primary", dark ? "#efefef" : "#191919"), soft: of("--color-text-secondary", "#777"), rule: of("--color-border-primary", dark ? "#383838" : "#ddd"), surface: of("--color-background-primary", dark ? "#191919" : "#fff") };
    }
    base(at, title, label) {
      return {
        responsive: true, maintainAspectRatio: false, animation: false, font: { family: "-apple-system, system-ui, sans-serif", size: 12 }, color: at.soft,
        plugins: { legend: { display: false }, tooltip: { backgroundColor: at.ink, titleColor: at.surface, bodyColor: at.surface, padding: 9, cornerRadius: 8, boxPadding: 5, multiKeyBackground: at.surface, callbacks: { title, label } } },
      };
    }
    round(v, x, s, rows, type) {
      const at = this.look(), kept = rows.filter((r) => r[s.key] > 0).sort((a, b) => b[s.key] - a[s.key]).map((r) => ({ label: text(r[x.key], x.type), n: r[s.key] }));
      if (kept.length > 6) kept.push({ label: words()[6], n: kept.splice(5).reduce((t, r) => t + r.n, 0), rest: true });
      const colour = (r, i) => (r.rest ? at.soft : at.series[i]);
      const total = kept.reduce((t, r) => t + r.n, 0), share = (n) => new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: n / total < 0.1 ? 1 : 0 }).format(n / total);
      const box = el("div", "round"), legend = el("div", "legend"), o = this.base(at, () => "", (i) => ` ${kept[i.dataIndex].label} : ${text(kept[i.dataIndex].n, type, v.currency)} (${share(kept[i.dataIndex].n)})`);
      kept.forEach((r, i) => legend.append(this.key(colour(r, i), r.label, `${text(r.n, type, v.currency)} · ${share(r.n)}`)));
      box.append(this.canvas(v, 170, { type: "doughnut", data: { labels: kept.map((r) => r.label), datasets: [{ data: kept.map((r) => r.n), backgroundColor: kept.map(colour), borderColor: at.surface, borderWidth: 2 }] }, options: { ...o, cutout: "62%" } }), legend);
      return [box];
    }
    plain(v, x, all, rows, type) {
      const at = this.look(), line = v.kind === "line", days = line && x.type === "date", scale = type === "money" ? 100 : 1, out = [], flat = !line && v.horizontal === true;
      const short = (t, n = 22) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
      const name = (r) => x.type === "month" ? new Date(`${String(r[x.key]).slice(0, 7)}-15T12:00:00`).toLocaleDateString(locale, { month: "short" }) : x.type === "date" ? new Date(`${String(r[x.key]).slice(0, 10)}T12:00:00`).toLocaleDateString(locale, { day: "numeric", month: "short" }) : short(text(r[x.key], x.type));
      // Days stand where they fall, not side by side: a quiet month is seen as one.
      const nth = (r) => Date.parse(`${String(r[x.key]).slice(0, 10)}T12:00:00Z`) / 86_400_000, sorted = days ? [...rows].sort((a, b) => nth(a) - nth(b)) : rows;
      const axis = (n) => new Intl.NumberFormat(locale, { ...(type === "money" ? { style: "currency", currency: v.currency || "EUR" } : {}), ...(Math.abs(n) >= 10_000 ? { notation: "compact" } : {}), maximumFractionDigits: Number.isInteger(n) ? 0 : 2, minimumFractionDigits: 0 }).format(n);
      if (all.length > 1) { const legend = el("div", "legend"); all.forEach((s, i) => legend.append(this.key(at.series[i], s.label))); out.push(legend); }
      const datasets = all.map((s, i) => {
        const n = sorted.map((r) => { const a = amount(r[s.key]); return a === null ? null : a / scale; }), data = days ? n.map((y, j) => ({ x: nth(sorted[j]), y })) : n, colour = at.series[i];
        return line ? { label: s.label, data, clip: 8, borderColor: colour, backgroundColor: colour, borderWidth: 2, borderJoinStyle: "round", pointRadius: sorted.length > 24 ? 0 : 4, pointHoverRadius: 5, pointBorderColor: at.surface, pointBorderWidth: 1.5 }
          : { label: s.label, data, backgroundColor: colour, maxBarThickness: 24, borderRadius: v.stacked ? 0 : 4, borderSkipped: v.stacked ? false : "start", borderColor: at.surface, borderWidth: v.stacked ? 1 : 0 };
      });
      const o = this.base(at, (i) => text(sorted[i[0].dataIndex][x.key], x.type), (i) => ` ${all[i.datasetIndex].label ? `${all[i.datasetIndex].label} : ` : ""}${text(sorted[i.dataIndex][all[i.datasetIndex].key], type, v.currency)}`);
      // First days of months, once there are some to show.
      const firsts = (s) => { const out = [], d = new Date(s.min * 86_400_000); d.setUTCDate(1); d.setUTCHours(12); while (d / 86_400_000 <= s.max) { if (d / 86_400_000 >= s.min) out.push(d / 86_400_000); d.setUTCMonth(d.getUTCMonth() + 1); } const by = Math.ceil(out.length / 6); return out.filter((_, i) => i % by === 0); };
      const names = { type: days ? "linear" : "category", stacked: v.stacked === true, grid: { display: false }, border: { color: at.rule }, ticks: { color: at.soft, maxRotation: 0, autoSkip: !flat, autoSkipPadding: 12, ...(days ? { maxTicksLimit: 6, precision: 0, callback: (d) => { const at = new Date(d * 86_400_000), far = at.getUTCDate() === 1; return at.toLocaleDateString(locale, { ...(far && nth(sorted.at(-1)) - nth(sorted[0]) > 60 ? {} : { day: "numeric" }), month: "short" }); } } : {}) },
        ...(days ? { min: nth(sorted[0]), max: nth(sorted.at(-1)) === nth(sorted[0]) ? undefined : nth(sorted.at(-1)), offset: false, afterBuildTicks: (s) => { if (s.max - s.min > 60) s.ticks = firsts(s).map((value) => ({ value })); } } : {}) };
      const limit = v.limit && Number.isFinite(v.limit.value) ? v.limit.value / scale : null;
      const values = { stacked: v.stacked === true, beginAtZero: !line, ...(limit === null ? {} : { suggestedMax: limit, suggestedMin: limit }), grid: { color: at.rule, drawTicks: false }, border: { display: false }, ticks: { color: at.soft, padding: 6, maxTicksLimit: 6, callback: (n) => axis(n) } };
      if (limit !== null && !line) values.suggestedMin = Math.min(0, limit);
      // The limit is drawn over the bars, with its name and its amount.
      const over = { id: "limit", afterDatasetsDraw: (c) => {
        if (limit === null) return;
        const g = c.ctx, a = c.chartArea, p = c.scales[flat ? "x" : "y"].getPixelForValue(limit); g.save(); g.strokeStyle = at.soft; g.lineWidth = 1.5; g.setLineDash([6, 4]); g.beginPath();
        flat ? (g.moveTo(p, a.top), g.lineTo(p, a.bottom)) : (g.moveTo(a.left, p), g.lineTo(a.right, p)); g.stroke(); g.setLineDash([]);
        g.font = "12px -apple-system, system-ui, sans-serif"; const t = `${v.limit.label ? `${v.limit.label} : ` : ""}${axis(limit)}`, w = g.measureText(t).width, tx = flat ? Math.min(Math.max(p - w / 2, a.left), a.right - w) : a.right - w, ty = flat ? a.top - 4 : p - 5 < a.top + 12 ? p + 14 : p - 5;
        g.fillStyle = at.surface; g.globalAlpha = .85; g.fillRect(tx - 3, ty - 11, w + 6, 15); g.globalAlpha = 1; g.fillStyle = at.soft; g.fillText(t, tx, ty); g.restore();
      } };
      out.push(this.canvas(v, flat ? rows.length * Math.max(30, all.length * (v.stacked ? 0 : 16) + 12) + 34 : 220, {
        type: line ? "line" : "bar", data: { labels: days ? undefined : sorted.map(name), datasets }, plugins: [over],
        options: { ...o, layout: { padding: { top: flat && limit !== null ? 18 : 6, right: days ? 8 : 0 } }, indexAxis: flat ? "y" : "x", interaction: { mode: "index", intersect: false, axis: flat ? "y" : "x" }, scales: flat ? { x: values, y: names } : { x: names, y: values } },
      }));
      return out;
    }
  });

  addEventListener("DOMContentLoaded", () => {
    const s = el("style", "", "html,body{margin:0;background:transparent}body{padding:2px;font:15px/1.4 -apple-system,system-ui,sans-serif;color:var(--color-text-primary,CanvasText)}html.full body{padding:4px 22px 40px}mc-row:has(mc-field)>mc-button{margin-top:23px}");
    document.head.prepend(s);
    let was = 0;
    new ResizeObserver(() => { const h = Math.ceil(document.documentElement.getBoundingClientRect().height); if (h !== was) { was = h; post({ method: "ui/notifications/size-changed", params: { width: document.documentElement.clientWidth, height: h } }); } }).observe(document.documentElement);
    ask("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: document.title || "action", version: "1" }, appCapabilities: {} })
      .then((r) => { context(r && r.hostContext); post({ method: "ui/notifications/initialized", params: {} }); });
  });
})();
