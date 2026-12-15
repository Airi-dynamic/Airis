/**
 * Synchronous, text-preserving DOM moves shared by independently bundled reader
 * passes. Exact wrap/unwrap records and proven layout-only writes are exempt.
 * Pending edits are delivered before each transaction; all other records reach
 * search. No persistent attribute or time window can hide a later author edit.
 */
import { SEARCH_IGNORED_SELECTOR } from "../../../shared/search/search-projection.mjs";

const EVENT = "airi:search-presentation-moves";
const READING_PRESENTATION = "airi:logical-reading-presentation";
const READING_HOST = Symbol.for("airi.logical-reading-presentation-host");

/** Native window ownership follows the authored host through a proven runtime
 * wrapper. The property is shared across bundles and never serialized; an
 * omitted host still retires together with its editor and wrapper. */
export function logicalReadingPresentationHost(node) {
  for (;;) {
    const host = node[READING_HOST];
    if (!(host instanceof HTMLElement) || host.parentNode !== node) return node;
    node = host;
  }
}
const notify = (parent, records, geometryRoot) =>
  parent.dispatchEvent(new CustomEvent(EVENT, { bubbles: true, detail: { records, geometryRoot } }));

/** A live interaction can own empty scroll space inside a native ancestor.
 * Keep that node through window reconciliation until its owner releases it;
 * it has no authored logical identity and never retains an omitted subtree. */
export function retainLogicalReadingPresentation(node) {
  const publish = (retain) =>
    node.dispatchEvent(new CustomEvent(READING_PRESENTATION, { bubbles: true, detail: { node, retain } }));
  publish(true);
  return () => publish(false);
}

export function observeLogicalReadingPresentations(root, signal) {
  const retained = new WeakSet();
  root.addEventListener(
    READING_PRESENTATION,
    (event) => {
      const { node, retain } = event.detail;
      if (!(node instanceof Node) || !root.contains(node)) return;
      if (retain) retained.add(node);
      else retained.delete(node);
    },
    { signal },
  );
  return retained;
}

/** Mount/unmount one node from an authenticated logical preparation. Flush
 * unrelated edits first and exempt only the exact native child-list moves.
 * A later author edit remains observable, including inside a mounted window. */
export function placeLogicalReadingNode(parent, node, before) {
  notify(parent, []);
  const previous = node.parentNode;
  const added = node.nodeType === Node.DOCUMENT_FRAGMENT_NODE ? [...node.childNodes] : [node];
  parent.insertBefore(node, before);
  notify(parent, [
    ...(previous ? [{ target: previous, added: [], removed: [node] }] : []),
    { target: parent, added, removed: [] },
  ]);
}
export function releaseLogicalReadingNode(node) {
  const parent = node.parentNode;
  if (!parent) return;
  notify(parent, []);
  parent.removeChild(node);
  notify(parent, [{ target: parent, added: [], removed: [node] }]);
}

/** Retire native bindings before an authenticated projection is detached.
 * This releases caches only: unrelated mutations are delivered first and no
 * text/visibility mutation is exempted by the retirement notification. */
export function releaseSearchProjectionBindings(roots) {
  if (!roots.length) return;
  const parent = roots[0].parentNode;
  if (!parent) return;
  notify(parent, []);
  parent.dispatchEvent(
    new CustomEvent(EVENT, { bubbles: true, detail: { records: [], releaseRoots: roots } }),
  );
}

export function wrapSearchPresentation(host, frame) {
  const parent = host.parentNode;
  if (!parent || frame.parentNode || frame.childNodes.length)
    throw new Error("search presentation requires an attached host and an empty detached frame");
  notify(parent, []);
  const expected = [
    { target: parent, added: [frame], removed: [] },
    { target: parent, added: [], removed: [host] },
    { target: frame, added: [host], removed: [] },
  ];
  try {
    host.before(frame);
    frame.append(host);
    Object.defineProperty(frame, READING_HOST, { value: host, configurable: true });
  } finally {
    notify(parent, expected);
  }
}

export function unwrapSearchPresentation(host, frame) {
  const parent = frame.parentNode;
  if (!parent || host.parentNode !== frame || frame.childNodes.length !== 1)
    throw new Error("search presentation requires a frame containing only its host");
  notify(parent, []);
  try {
    frame.replaceWith(host);
    delete frame[READING_HOST];
  } finally {
    notify(parent, [
      { target: frame, added: [], removed: [host] },
      { target: parent, added: [host], removed: [frame] },
    ]);
  }
}

/** A reader-owned offscreen slot changes rendering work, never searchable
 * visibility. Match only its exact root style records, after delivering any
 * pending author edits. Native list projections additionally move only margin
 * contributions and their proven block/list-item <-> contents box boundary.
 * Unexpected declarations retain normal invalidation. */
export function mutateSearchViewportStyle(root, write, nativeListProjection = false) {
  if (!root.isConnected) return write();
  notify(root, []);
  const declarations = () =>
    new Map(
      [...root.style].map((name) => [
        name,
        root.style.getPropertyValue(name) + "!" + root.style.getPropertyPriority(name),
      ]),
    );
  const before = declarations();
  const visibility = root.style.contentVisibility;
  const display = root.style.display;
  const nativeList =
    nativeListProjection &&
    root.matches(
      'ol[data-native-structure="list"],ul[data-native-structure="list"],li[data-native-list-item],[data-logical-gap]',
    );
  const capture = new MutationObserver(() => {});
  capture.observe(root, {
    attributes: true,
    attributeFilter: ["style", "data-reader-head-contained"],
    attributeOldValue: true,
  });
  let result;
  try {
    result = write();
    return result;
  } finally {
    const records = capture.takeRecords();
    capture.disconnect();
    const after = declarations();
    const safe =
      !result?.then &&
      ["", "auto", "visible"].includes(visibility) &&
      ["", "auto", "visible"].includes(root.style.contentVisibility) &&
      (before.get("display") === after.get("display") ||
        (nativeList &&
          ["", "contents"].includes(display) &&
          ["", "contents"].includes(root.style.display))) &&
      [...new Set([...before.keys(), ...after.keys()])].every(
        (name) =>
          before.get(name) === after.get(name) ||
          ["block-size", "min-height", "content-visibility", "--reader-head-block-size"].includes(name) ||
          (nativeList &&
            ["display", "margin", "margin-left", "margin-right", "margin-top", "margin-bottom"].includes(
              name,
            )),
      );
    notify(
      root,
      safe
        ? records.map((record) => ({
            type: record.type,
            target: record.target,
            attributeName: record.attributeName,
            oldValue: record.oldValue,
          }))
        : [],
    );
  }
}

/** Capture synchronous geometry writes after flushing pending edits. Authored
 * text identity, order and ownership must survive. Async callbacks or semantic
 * attribute changes are never exempt; no time window masks unrelated edits. */
export function mutateSearchGeometry(root, write, observe) {
  const started = observe ? performance.now() : 0;
  const texts = () => {
    const rows = [];
    if (root instanceof Element && root.matches(SEARCH_IGNORED_SELECTOR)) return rows;
    const append = (node) => {
      const ignored = node.parentElement?.closest(SEARCH_IGNORED_SELECTOR);
      // The proof owns this root only. An ignored ancestor outside it did not
      // stop the original traversal, while any ignored subtree inside it does.
      if (ignored && root.contains(ignored)) return;
      rows.push([node, node.nodeValue, node.parentNode, node.parentElement?.closest("[data-search-owner]")]);
    };
    if (root.nodeType === Node.TEXT_NODE) append(root);
    else {
      // Let the native walker pass paths, shapes and other textless markup.
      // SVG-only commits need no JS callback for every graphical descendant.
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) append(node);
    }
    return rows;
  };
  notify(root, []);
  const flushed = observe ? performance.now() : 0;
  const before = texts();
  const beforeReady = observe ? performance.now() : 0;
  const capture = new MutationObserver(() => {});
  capture.observe(root, {
    subtree: true,
    childList: true,
    characterData: true,
    characterDataOldValue: true,
    attributes: true,
    attributeOldValue: true,
  });
  let result;
  try {
    result = write();
    return result;
  } finally {
    const written = observe ? performance.now() : 0;
    const records = capture.takeRecords();
    capture.disconnect();
    const after = texts();
    const afterReady = observe ? performance.now() : 0;
    const unchanged =
      before.length === after.length &&
      before.every((row, i) => row.every((value, j) => value === after[i][j]));
    const safe =
      unchanged &&
      !result?.then &&
      records.every(
        (record) =>
          (record.target instanceof Element && record.target.closest(SEARCH_IGNORED_SELECTOR)) ||
          record.type === "childList" ||
          (record.type === "attributes" &&
            (["style", "class", "hidden"].includes(record.attributeName) ||
              (record.target instanceof SVGElement &&
                [
                  "viewBox",
                  "width",
                  "height",
                  "d",
                  "transform",
                  "x",
                  "y",
                  "x1",
                  "y1",
                  "x2",
                  "y2",
                  "points",
                  "marker-start",
                  "marker-end",
                ].includes(record.attributeName)))),
      );
    const checked = observe ? performance.now() : 0;
    if (safe)
      notify(
        root,
        records.map((record) => ({
          type: record.type,
          target: record.target,
          added: [...record.addedNodes],
          removed: [...record.removedNodes],
          attributeName: record.attributeName,
          oldValue: record.oldValue,
        })),
        root,
      );
    else notify(root, []);
    observe?.({
      flushMs: flushed - started,
      beforeMs: beforeReady - flushed,
      writeMs: written - beforeReady,
      afterMs: afterReady - written,
      checkMs: checked - afterReady,
      notifyMs: performance.now() - checked,
      records: records.length,
    });
  }
}

export function observeSearchPresentation(article, observer, onChanges, onMove, onRelease) {
  const addedEnd = Symbol(),
    removedEnd = Symbol();
  // Match exact records by node identity and sequence, with multiplicity.
  // A full native window can add thousands of siblings to the same layer;
  // findIndex/splice over its remaining records repeatedly scanned that window.
  // This index exists only during one synchronous notification. It grants no
  // exemption to a later edit or to an unlisted mutation of the same target.
  function* parts(record, expected) {
    const type = record.type ?? "childList";
    yield record.target;
    yield type;
    if (type === "childList") {
      yield* expected ? record.added : record.addedNodes;
      yield addedEnd;
      yield* expected ? record.removed : record.removedNodes;
      yield removedEnd;
    } else {
      yield record.attributeName;
      yield record.oldValue;
    }
  }
  const listener = (event) => {
    const records = observer.takeRecords();
    const root = { children: new Map(), count: 0 };
    for (const move of event.detail.records) {
      let branch = root;
      for (const key of parts(move, true)) {
        let next = branch.children.get(key);
        if (!next) branch.children.set(key, (next = { children: new Map(), count: 0 }));
        branch = next;
      }
      branch.count++;
    }
    let moved = false;
    const remaining = records.filter((record) => {
      let branch = root;
      for (const key of parts(record, false)) {
        branch = branch.children.get(key);
        if (!branch) return true;
      }
      if (!branch.count) return true;
      branch.count--;
      moved = true;
      // A geometry transaction proves text/ownership stability. Its styles
      // and classes may still change real visibility: let the corpus's normal
      // semantic attribute filter decide, without replaying native DOM moves.
      return !!event.detail.geometryRoot && record.type === "attributes";
    });
    if (remaining.length) onChanges(remaining);
    if (moved) onMove(event.detail.geometryRoot);
    if (event.detail.releaseRoots) onRelease?.(event.detail.releaseRoots);
  };
  article.addEventListener(EVENT, listener);
  return () => article.removeEventListener(EVENT, listener);
}
