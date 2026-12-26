# Actions of a project

An action is something a project teaches Maurice to do: "are we up to date?"
in one that keeps accounts. It is not part of Maurice. It is three files in
the project's own folder, read each time they are used, written by hand or by
a coding agent, and it rests on nothing but what this page describes.

```
<the project's folder>/Actions/<any name>/
  ACTION.md    name, description, and the instructions in words
  action.js    what it does
  view.html    how it is shown (optional)
```

## ACTION.md

Between two `---` lines at the head, `name:` and `description:`. The
description is what Maurice reads to know when to use it: say what it answers
and how people ask for it. The rest is for people. A folder without these, or
without `action.js`, is not an action yet.

## action.js

A standard module. It may import the `.js` files beside it (`./name.js`).

```js
export default async function ({ callTool, today, locale }) {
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

It answers an MCP tool result: `content` goes to the model, as the words of a
third party; `structuredContent` goes to the view as it is, and never through
the model.

It is interpreted by QuickJS in a process of its own: no disk, network,
process, timers or `Intl`. 30 seconds (`MAURICE_ACTION_SECONDS`), 512 MB, 40
million characters read, 400 000 answered.

In a conversation of the project held alone with Maurice, each action is a
tool, `action__<name>`. It runs with the member's rights; what another member
shares and has not agreed to send to the model's provider is left out.

## view.html

An [MCP App](https://modelcontextprotocol.io/extensions/apps/overview)
(`io.modelcontextprotocol/ui`, 2026-01-26), 200 000 characters at most. It is
kept with the answer, as its data is: changing it later changes nothing in the
answers already given. In the message it is the `view` of a `tool_data` block
`{ card: "app", title, result, resourceUri, view }`. The app shows it in a
sandboxed frame that reaches no address. Maurice's components are put at its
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

`<mc-figure>`, `<mc-table>`, `<mc-document>`, `<mc-row>`. Money is in cents. A
view made with another MCP Apps library works too, within the same limits.

What the host answers: `ui/initialize`, `ping`, `tools/call` for one tool,
`open_document { id }`, and the notifications `initialized` and
`size-changed`; it sends `tool-input`, `tool-result` and
`host-context-changed`. Any other request is refused.

## Not there yet

Arguments; anything but reading; a use outside a conversation; rooms; apps
other than Apple's, which show Maurice's words without the view.
