import { keyOf } from "../../storage/content-identity.mjs";
import { searchObservations } from "../../../src/shared/search/search-projection.mjs";

/** Paragraphs and authored section heads close in the accepted HTML5 tree.
 * Reusing its search product skips normalization/row export, while the source
 * traversal still supplies its real inherited heading and folding context. */
export async function logicalLiteralContributions({
  database,
  shell,
  products,
  occurrenceAt,
  placement,
  reservations,
  addOwner,
  addGroup,
  signal,
}) {
  database.exec("CREATE TABLE closed_literal_inputs(node INTEGER PRIMARY KEY,value TEXT NOT NULL)");
  const insert = database.prepare("INSERT INTO closed_literal_inputs VALUES(?,?)"),
    get = database.prepare("SELECT value FROM closed_literal_inputs WHERE node=?");
  const content = (node) => ({
    nodeName: node.nodeName,
    ...(node.tagName ? { tag: node.tagName, namespace: node.namespaceURI, attrs: node.attrs } : {}),
    ...(node.value !== undefined ? { text: node.value } : {}),
    ...(node.data !== undefined ? { comment: node.data } : {}),
    children: (node.childNodes ?? []).map(content),
  });
  const attr = (node, name) => node.attrs?.find((row) => row.name === name)?.value;
  const candidates = database.prepare(
    "SELECT id FROM html_nodes WHERE kind='element' AND name=? ORDER BY id",
  );
  // A head is one native control, including its formatted symbols. A nested
  // delivery slot retains its own component/range boundary instead.
  const hasUnit = (node) => {
    if (attr(node, "data-compiler-unit") !== undefined) return true;
    for (const child of node.childNodes ?? []) if (hasUnit(child)) return true;
    return false;
  };
  const enclosed = (id) => {
    let parent = shell.read(id)?.parent;
    while (parent != null) {
      if (get.get(parent)) return true;
      parent = shell.read(parent)?.parent;
    }
    return false;
  };
  for (const tag of ["header", "p"])
    for (const { id } of candidates.iterate(tag)) {
      signal?.throwIfAborted();
      const node = shell.view(id),
        occurrence = occurrenceAt(node);
      if (!occurrence) continue;
      if (
        tag === "header" &&
        (!attr(node, "class")?.split(/\s+/u).includes("section-head") ||
          attr(node, "data-section-head") === undefined ||
          hasUnit(node))
      )
        continue;
      if (enclosed(id)) continue;
      const name = "literal:" + keyOf(placement ?? "article", occurrence, node.nodeName),
        input = keyOf("closed-literal-input/1", content(node)),
        prior = await products.prior(name, input);
      insert.run(id, JSON.stringify({ occurrence: name, input, retained: prior?.content.search ?? null }));
    }
  let active = null;
  const at = (node) => {
    const id = shell.id(node),
      row = id === undefined ? null : get.get(id);
    return row ? { node: id, root: node, ...JSON.parse(row.value) } : null;
  };
  return {
    identity(node) {
      const value = at(node);
      return value ? { occurrence: value.occurrence, input: value.input } : null;
    },
    reservations: {
      has(id) {
        const present = reservations.has(id);
        active?.probes.set(id, present);
        return present;
      },
    },
    observations(node, context, adapter) {
      if (!at(node)) return null;
      let folded = context.parentFolded;
      return {
        events: searchObservations(
          node,
          { ...adapter, observations: undefined },
          {
            ...context,
            onEnd: (state) => {
              folded = state.folded;
            },
          },
        ),
        get folded() {
          return folded;
        },
      };
    },
    checkpoint(node, context) {
      const current = at(node);
      if (!current) return null;
      const contextKey = keyOf(context),
        literal = current.retained?.literal;
      if (
        literal?.context === contextKey &&
        literal.reservations.every(([id, present]) => reservations.has(id) === present)
      ) {
        for (const owner of literal.owners) {
          let target = node;
          for (const slot of owner.path) target = target.childNodes[slot];
          addOwner.run(shell.id(target), owner.id);
        }
        addGroup.run(
          null,
          JSON.stringify({
            closedLiteral: {
              occurrence: current.occurrence,
              input: current.input,
              search: current.retained,
            },
          }),
        );
        return { sections: [], rows: [], output: literal.output, folded: literal.folded };
      }
      active = { ...current, context: contextKey, rows: [], owners: [], probes: new Map() };
      return null;
    },
    owner(owner, id) {
      if (!active) return;
      active.owners.push({ path: shell.locators().pathOf(owner, active.root), id });
    },
    segment(record) {
      if (!active) return false;
      active.rows.push(record);
      return true;
    },
    end(node, output, folded) {
      if (!active || active.node !== shell.id(node)) return;
      addGroup.run(
        null,
        JSON.stringify({
          closedLiteral: {
            occurrence: active.occurrence,
            input: active.input,
            rows: active.rows,
            literal: {
              context: active.context,
              output,
              folded,
              owners: active.owners,
              reservations: [...active.probes],
            },
          },
        }),
      );
      active = null;
    },
  };
}
