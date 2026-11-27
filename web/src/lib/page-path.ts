// The path of the page being rendered, as the templates reason about it.
//
// With `build.format: "file"` a static build hands a page its file's path:
// "/index.html" for the home page, "/fr/index.html" for the French one, where
// a request for the same page gives "/" and "/fr/". Everything that derives a
// link from the current page — the other language's address, the canonical
// URL, "is this the home page?" — wants the second form.

/** "/index.html" → "/", "/fr/index.html" → "/fr/", "/notes.html" → "/notes.html". */
export function pagePath(pathname: string): string {
  return pathname.replace(/(^|\/)index(\.html)?$/, "$1") || "/";
}
