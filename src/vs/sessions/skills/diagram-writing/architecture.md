# Architecture — flowchart of components

**Reach for it when** the code crosses component boundaries — a feature, flow or system whose parts live in different layers, processes or deployables (a web page and the API it calls, a handler and the store it writes, a service and the external API it reaches), or a single file that wires such components together (an entry point, a request handler, a contribution, a composition root). The thing worth understanding is *which parts take part, where each one lives, and what flows between them*, not one routine's branching (that is Logic) or one type's members (that is Structure).

Its `type` is `architecture`, but its Mermaid source begins with `flowchart`: an Architecture view is a flowchart drawn in the shape below. Never use Mermaid's `architecture-beta` diagram, which cannot label its edges.

**Show:**
- **One subgraph per component**: each deployable, process, layer or package the code runs in (`Admin site`, `API`, `Extension host`, `Workbench`). Give each a human-readable title (`subgraph API["API"]`) and `direction TB` inside it. Nest a subgraph only when the code really nests (a package inside a service).
- **One node per real function, class or resource that takes part**, inside the subgraph of the component it lives in. Label each node `file.symbol`: the file's base name and the real identifier (`["order-detail.js.updateOrderStatus"]`, `["chatService.ts.ChatService"]`), so the reader can tell where every box lives without opening it.
- **Data stores and external systems as their own shapes**, outside the subgraphs unless a component owns them: a database, table, queue or cache as a cylinder (`store[("template.yaml.BustsMetadataTable")]`), an external API or service as a stadium (`stripe(["Stripe API"])`). Name a store by where it is declared when the code declares it.
- **Numbered edges for every call or message between nodes**: label each edge with its step number and what flows, `a -- "3 · checks the admin login" --> b`. Number in the order things happen, one numbering per flow, and continue the count across flows (1–8 move an order, 9–10 mark it complete, 11–12 list orders) so each number is unique. Name the request on a cross-process edge (`"1 · POST /admin/manual/{bustId}/status"`).
- **Everything the flow touches**: every function, class, store and external system it calls, reads or writes. Include each one, even a small helper or a check, so a reader can trust that what the diagram doesn't show isn't there.

**Mermaid essentials:**
- Begin with `flowchart TD` (`flowchart LR` when the components sit side by side, such as client → server → store).
- Short node ids (`upd`, `handler`, `store`) with the `file.symbol` label in quotes: `upd["order-detail.js.updateOrderStatus"]`.
- Labeled edges in the dash form `a -- "1 · what flows" --> b`; use `-. "2 · fires event" .->` for an asynchronous or event-driven hop.
- Quote every label that holds punctuation (`.`, `/`, `{`, `(`, `·`).

**Links:** link every node by its label, with `kind` `function`, `class` or `attribute` (a store declared in config is an `attribute` of that file), its `file`, and its `line` when you read it. Link each edge by its label text only when it names a real call or endpoint handler.

**Avoid:** a node for prose (`validate input`); branching inside a routine (draw that as Logic); listing a class's members (that is Structure); a box that stands for nothing in the code (a component subgraph is the only grouping you add, and it must name a real deployable, process, layer or package).

**Showing changes** (see "Showing changes" in the main skill):
- A new or edited function or store is marked by its node's label (`order-detail.js.updateOrderStatus`).
- A new, changed or removed call is marked by its edge's label text. When renumbering would change every later label, keep the existing numbers and give a new step the next free number instead.
- A removed node stays drawn, together with every edge into or out of it, inside one removed pair. A removed component is wrapped whole, from `subgraph` to its `end`.
