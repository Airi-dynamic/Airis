import { readStoredLogicalRange } from "../../logical/storage/logical-range-store.mjs";
import { readingPositionReader } from "./content-reading-position-reader.mjs";
import { logicalNativeDocumentReader } from "../../logical/program/logical-native-document-reader.mjs";
import { logicalNodeAddress } from "../../../src/shared/logical/logical-document.mjs";
import { logicalRangeRows, logicalRangeByExtent } from "../../../src/shared/logical/logical-range.mjs";
import { readingFlowEdges } from "./content-reading-edges.mjs";

/** Complete the immutable ancestor/control decision at publication. Runtime
 * consumes only the selected ordered rows, rather than rediscovering this tree
 * through object-storage round trips for every scrolling window. */
export function compiledReadingUnits({ store, manifest, signal, address }) {
  const frontier = new Map(),
    native = logicalNativeDocumentReader({ store, manifest, signal }),
    { node, field, attributes } = native,
    positionStore = { get: native.bytes },
    read = (ref) => readStoredLogicalRange(store, ref, signal),
    flowPosition =
      manifest.flowPositions && readingPositionReader(positionStore, manifest.flowPositions, signal),
    shardPosition =
      manifest.shardPositions && readingPositionReader(positionStore, manifest.shardPositions, signal),
    children = async function* (parent) {
      if (!parent.node.children?.count) return;
      for await (const child of logicalRangeRows(parent.node.children, read, { signal })) {
        const value = await node(child.value.node);
        if (
          value.key !== child.value.key ||
          value.parent !== parent.node.key ||
          value.span?.count !== child.extent
        )
          throw Error("Compiled reader child differs from its source");
        yield { node: value, from: parent.from + child.start, parent };
      }
    },
    nativeChildren = async function* (parent) {
      for await (const child of children(parent)) {
        if (child.node.type === "shard" && child.node.children.count) yield* nativeChildren(child);
        else yield child;
      }
    },
    withClass = async (parent, name) => {
      for await (const child of nativeChildren(parent))
        if (
          (await attributes(child.node)).some(
            (attribute) => attribute.name === "class" && attribute.value.split(/\s+/u).includes(name),
          )
        )
          return child;
      return null;
    },
    edges = readingFlowEdges({ node, field, attributes, read, signal });
  let previousPath = [],
    previousFrom = -1,
    previousTo = -1,
    textRows,
    textRow,
    previousAuthorities = new Map(),
    previousEdges = new Map();
  return {
    dispose: native.dispose,
    resolve: native.resolve,
    attributes,
    /** Verify the finite dependencies of a completed delivery group without
     * reopening its row paths. Adjacent groups retain only shared authorities. */
    async authorities(keys) {
      const current = new Map(),
        missing = [];
      for (const key of keys) {
        const known = previousAuthorities.get(key);
        if (known) current.set(key, known);
        else missing.push(key);
      }
      if (missing.length) {
        const found = await native.resolve(missing.map((key) => logicalNodeAddress("node", key)));
        for (const key of missing) {
          const authority = found.get(logicalNodeAddress("node", key));
          if (authority) current.set(key, authority);
        }
      }
      previousAuthorities = current;
      return current;
    },
    descriptor: native.descriptor,
    retainEdges(keys) {
      const current = new Set(keys);
      previousEdges = new Map([...previousEdges].filter(([key]) => current.has(key)));
      edges.retain(current);
    },
    async edges(key, authority, parentAuthority, position) {
      authority ??= (await native.resolve([logicalNodeAddress("node", key)])).get(
        logicalNodeAddress("node", key),
      );
      if (!authority) throw Error("Native flow edge has no current source");
      const value = await native.descriptor(authority);
      if (
        value.parent &&
        (!parentAuthority || (await native.descriptor(parentAuthority)).key !== value.parent)
      )
        parentAuthority = (await native.resolve([logicalNodeAddress("node", value.parent)])).get(
          logicalNodeAddress("node", value.parent),
        );
      const known = previousEdges.get(key);
      if (known?.reference === authority.reference && known.parent === parentAuthority?.reference)
        return known.value;
      const placed =
        position?.from !== undefined
          ? { start: position.from }
          : value.parent === null
            ? { start: 0 }
            : await flowPosition(logicalNodeAddress("node", key));
      if (!placed) throw Error("Native flow edge has no current placement");
      const parentNode = parentAuthority && (await native.descriptor(parentAuthority)),
        parentPosition =
          parentNode &&
          (position?.parent === value.parent && position.parentFrom !== undefined
            ? { start: position.parentFrom }
            : await flowPosition(logicalNodeAddress("node", parentNode.key)));
      const result = await edges.forEntry({
        node: value,
        from: placed.start,
        ...(parentNode && parentPosition ? { parent: { node: parentNode, from: parentPosition.start } } : {}),
      });
      previousEdges.set(key, {
        reference: authority.reference,
        parent: parentAuthority?.reference,
        value: result,
      });
      return result;
    },
    async position(key, kind) {
      const value = await (kind === "flow" ? flowPosition : shardPosition)(logicalNodeAddress("node", key));
      if (!value) throw Error("Compiled reading position is unavailable");
      return kind === "flow" ? value.start : value.ordinal;
    },
    async row(row) {
      let selected = new Map(),
        ranges = [{ from: 0, to: row.extent }],
        shells = [],
        resources = new Set();
      const root = previousPath[0] ?? { node: await node(manifest.root), from: 0 },
        path = [];
      const remember = async (entry, shell = false, recipe) => {
        const prior = selected.get(entry.node.key);
        if (prior && (!prior.shell || shell)) return;
        let value = entry.node;
        if (entry.placed) value = entry.placed;
        else if (value.type === "shard" && shardPosition) {
          const position = await shardPosition(logicalNodeAddress("node", value.key));
          if (!position) throw Error("Compiled reader shard placement is unavailable");
          value = { ...value, shard: position.ordinal };
          entry.placed = value;
        }
        selected.set(value.key, {
          node: value,
          offset: entry.from - row.start,
          ...(value.attributes ? { attributes: await attributes(value) } : {}),
          ...(shell ? { shell: true } : {}),
          ...(recipe ? { recipe } : {}),
          ...(shell || entry === owner ? { edges: await edges.forEntry(entry) } : {}),
        });
        if (value.attributes)
          for await (const _ of logicalRangeRows(
            value.attributes,
            async (reference) => {
              if (!reference.inline) resources.add(reference.digest);
              return read(reference);
            },
            { signal },
          )) {
            /* Component helpers consume these original fields too. */
          }
      };
      const find = async (entry, key, from, extent, result) => {
        result.push(entry);
        if (entry.node.key === key) return true;
        if (entry.node.children?.count)
          for await (const child of logicalRangeByExtent(
            entry.node.children,
            read,
            Math.max(0, from - entry.from),
            Math.min(entry.node.span.count, from + extent - entry.from),
            signal,
          )) {
            const value = await node(child.value.node);
            if (
              value.parent !== entry.node.key ||
              value.key !== child.value.key ||
              value.span?.count !== child.extent
            )
              throw Error("Compiled reader path differs from its source");
            if (
              await find(
                { node: value, from: entry.from + child.start, parent: entry },
                key,
                from,
                extent,
                result,
              )
            )
              return true;
          }
        result.pop();
        return false;
      };
      // Ordered rows retain only their open ancestor frontier. Each shared
      // ancestor and its current shard placement is resolved once on entry.
      if (row.start >= previousFrom)
        for (const entry of previousPath) {
          if (
            entry.node.key === row.value.key ||
            row.start < entry.from ||
            row.start + row.extent > entry.from + entry.node.span.count
          )
            break;
          path.push(entry);
        }
      const base = path.pop() ?? root;
      if (!(await find(base, row.value.key, row.start, row.extent, path)))
        throw Error("Compiled reading row has no native path");
      previousPath = path;
      previousFrom = row.start;
      const owner = path.at(-1);
      if (owner.from !== row.start || owner.node.span?.count !== row.extent)
        throw Error("Compiled reading row extent differs");
      if (manifest.textLayout) {
        // Completed delivery groups may skip most source rows. Resume this
        // native recipe cursor at the demanded interval, not at document zero.
        if (!textRows || previousTo !== row.start) {
          textRows = logicalRangeByExtent(
            manifest.textLayout,
            read,
            row.start,
            manifest.textLayout.extent,
            signal,
          );
          textRow = undefined;
        }
        if (!textRow) textRow = await textRows.next();
        while (!textRow.done && textRow.value.start < owner.from) textRow = await textRows.next();
      }
      previousTo = row.start + row.extent;
      for (const ancestor of path.slice(0, -1)) await remember(ancestor, true);
      const active = new Set(path.map((entry) => entry.node.key));
      for (const key of frontier.keys()) if (!active.has(key)) frontier.delete(key);
      edges.retain(active);
      const resourceRead = async (ref) => {
          if (!ref.inline) resources.add(ref.digest);
          return read(ref);
        },
        includeField = async (ref) => {
          if (ref)
            for await (const _ of logicalRangeRows(ref, resourceRead, { signal })) {
              /* Native field pages. */
            }
        },
        includeRecipe = async (recipe) => {
          for await (const { value } of logicalRangeRows(recipe, resourceRead, { signal })) {
            await includeField(value.attributes);
            await includeField(value.text);
            await includeField(value.shell);
            if (value.delivery) {
              await includeField(value.delivery);
              const delivery = JSON.parse(await field(value.delivery));
              if (delivery.body) resources.add(delivery.body);
            }
            if (value.fragments)
              for await (const fragment of logicalRangeRows(value.fragments, resourceRead, { signal }))
                await includeField(fragment.value);
            if (
              value.type === "shard" ||
              (value.type === "element" && ["details", "summary"].includes(value.tag))
            ) {
              const key = logicalNodeAddress("node", value.key),
                authority = (await native.resolve([key])).get(key),
                descriptor = authority && (await native.descriptor(authority)),
                position = flowPosition && (await flowPosition(logicalNodeAddress("node", value.key)));
              if (!descriptor || !position || descriptor.type !== value.type)
                throw Error("Compiled native recipe binding is unavailable");
              // A full recipe owns its DOM, but its disclosure remains a
              // reader control. Carry that existing descriptor and summary
              // placement so a first click does not rediscover its ancestors.
              await remember({ node: descriptor, from: position.start }, value.type === "shard");
            }
          }
        },
        recipeFor = async (entry) => {
          if (!entry.node.layoutRoot || !manifest.textLayout) return undefined;
          if (entry === owner && textRow && !textRow.done) {
            const candidate = textRow.value;
            if (
              candidate.start === entry.from &&
              candidate.extent === entry.node.span.count &&
              candidate.value.key === entry.node.key
            )
              return candidate.value.presentationText?.nodes;
          }
          for await (const candidate of logicalRangeByExtent(
            manifest.textLayout,
            read,
            entry.from,
            entry.from + entry.node.span.count,
            signal,
          ))
            if (
              candidate.start === entry.from &&
              candidate.extent === entry.node.span.count &&
              candidate.value.key === entry.node.key
            )
              return candidate.value.presentationText?.nodes;
          return undefined;
        },
        complete = async (entry, holes = new Set()) => {
          if (holes.has(entry.node.key)) {
            await remember(entry, true);
            return;
          }
          const recipe = !entry.node.component && (await recipeFor(entry));
          await remember(entry, false, recipe);
          if (entry.node.component?.kind === "diagram") {
            const native = selected.get(entry.node.key);
            native.attributes = [
              ...(native.attributes ?? []),
              { name: "data-reading-complete-component", value: "diagram" },
            ];
          }
          if (recipe) {
            await includeRecipe(recipe);
            return;
          }
          await includeField(entry.node.text);
          if (entry.node.fragments)
            for await (const fragment of logicalRangeRows(entry.node.fragments, resourceRead, { signal }))
              await includeField(fragment.value);
          if (entry.node.delivery) {
            await includeField(entry.node.delivery);
            const delivery = JSON.parse(await field(entry.node.delivery));
            if (delivery.body) resources.add(delivery.body);
          }
          // Ordinary diagrams are one reader component. Keep their existing
          // native member recipes in this mount product; a camera change must
          // not fetch and reconstruct those same members a second time.
          const excluded =
            entry.node.component && entry.node.component.kind !== "diagram"
              ? new Set(entry.node.component.holes)
              : holes;
          for await (const child of children(entry)) await complete(child, excluded);
        },
        shellPath = async (entry) => {
          const ancestors = [];
          if (!(await find(root, entry.node.key, entry.from, entry.node.span.count, ancestors)))
            throw Error("Compiled reader control has no native path");
          for (const ancestor of ancestors) await remember(ancestor, true);
        },
        include = async (entry) => {
          if (!entry) return;
          await shellPath(entry);
          ranges.push({ from: entry.from - row.start, to: entry.from + entry.node.span.count - row.start });
          await complete(entry);
        },
        summary = async (entry) => {
          for await (const child of nativeChildren(entry))
            if (child.node.tag === "summary") {
              await include(child);
              return;
            }
        };
      await complete(owner);
      for (const entry of path) {
        if (entry.node.layoutRoot) continue;
        const target = { selected, ranges, shells, resources };
        let support = frontier.get(entry.node.key);
        if (!support) {
          // Only ancestors of the current ordered frontier retain their finite
          // controls. Leaving a section releases its preparation immediately.
          // This prevents a long source block from rediscovering the same five
          // phase labels once per line, without a document-sized node cache.
          selected = new Map();
          ranges = [];
          shells = [];
          resources = new Set();
          const attrs = new Map((await attributes(entry.node)).map(({ name, value }) => [name, value])),
            classes = (attrs.get("class") ?? "").split(/\s+/u);
          if (entry.node.tag === "details") await summary(entry);
          if (attrs.has("data-reader-section")) {
            const head = await withClass(entry, "section-head");
            // Chapter headers are not sticky. Their own ordered rows prepare
            // the native title and controls when that interval is requested.
            // Keep only its presentation facts for the ancestor guide colour.
            if (head) await shellPath(head);
            const body = await withClass(entry, "section-body");
            if (body) {
              await shellPath(body);
              shells.push({
                key: body.node.key,
                from: body.from - row.start,
                to: body.from + body.node.span.count - row.start,
              });
            }
          }
          if (classes.includes("context-host") || classes.includes("reader-block-shell"))
            await include(await withClass(entry, "reader-block-tools"));
          if (classes.includes("reader-block-shell")) {
            const block = await withClass(entry, "reader-block");
            if (block) {
              await shellPath(block);
              await summary(block);
              const context = await withClass(block, "ctx-context"),
                body = context && (await withClass(context, "ctx-body"));
              if (body) {
                // The outside Context button controls this identity even
                // while its hidden body owns no mounted reading content.
                await shellPath(body);
                shells.push({
                  key: body.node.key,
                  from: body.from - row.start,
                  to: body.from + body.node.span.count - row.start,
                });
              }
            }
            if (attrs.get("data-native-structure") === "matrix") {
              const scroll = await withClass(block ?? entry, "mx-scroll"),
                grid = scroll && (await withClass(scroll, "mx-grid")),
                head = grid && (await withClass(grid, "mx-headrow"));
              if (scroll) await shellPath(scroll);
              if (grid) await shellPath(grid);
              await include(head);
            }
          }
          if (classes.includes("bl-table") && manifest.layout)
            for await (const first of logicalRangeByExtent(
              manifest.layout,
              read,
              entry.from,
              entry.from + 1,
              signal,
            )) {
              if (first.start === entry.from)
                await include({ node: await node(first.value.node), from: first.start });
              break;
            }
          if (attrs.has("data-context-body")) {
            const parent = path.find((candidate) => candidate.node.key === entry.node.parent);
            if (parent) await include(await withClass(parent, "ctx-entry-slot"));
            await include(await withClass(entry, "ctx-toolbar"));
            // Stage buttons already navigate through their authored target
            // IDs. Only the current phase is an ancestor of this row; its
            // ordinary details support above supplies its real summary.
          }
          support = {
            origin: row.start,
            nodes: [...selected.values()],
            ranges,
            shells,
            resources: [...resources],
          };
          frontier.set(entry.node.key, support);
        }
        ({ selected, ranges, shells, resources } = target);
        const shift = support.origin - row.start;
        for (const value of support.nodes) {
          const prior = selected.get(value.node.key);
          if (!prior || (prior.shell && !value.shell))
            selected.set(value.node.key, { ...value, offset: value.offset + shift });
        }
        ranges.push(...support.ranges.map((value) => ({ from: value.from + shift, to: value.to + shift })));
        shells.push(
          ...support.shells.map((value) => ({ ...value, from: value.from + shift, to: value.to + shift })),
        );
        for (const hash of support.resources) resources.add(hash);
      }
      const members = [...resources].map((hash) => [hash, address(hash)]);
      return {
        version: 1,
        ordinary: [...selected.values()].every(
          ({ node, shell }) => shell || (!node.component && node.presentation?.mount !== "component"),
        ),
        extent: row.extent,
        nodes: [...selected.values()],
        ranges,
        shells,
        ...(members.length ? { members } : {}),
      };
    },
  };
}
