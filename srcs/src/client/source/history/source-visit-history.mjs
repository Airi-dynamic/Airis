import { randomUUID } from "../../../shared/random-uuid.mjs";
import { logicalStateIndex } from "../../logical/state/logical-state-store.ts";
import { prepareIndexValue } from "../../../shared/search/index-tree.mjs";
import { sourceHistoryWindow } from "./source-history-window.mjs";

const key = (kind, index) => `${kind}/${String(index).padStart(16, "0")}`;
const label = (entry) => {
  const file = entry.link.binding.location.file,
    name = file.split("/").at(-1) || file,
    line = entry.link.range?.startLineNumber ?? entry.link.originLine;
  return { index: entry.index, label: line ? `${name}:${line}` : name, title: file };
};
const snapshot = (entry) => ({
  ...entry,
  link: { ...entry.link, uri: entry.link.uri?.toString() },
});

/** Private source visits use the same local authenticated pages as Peek.
 * One current visit and its current browser association stay live. Previous
 * associations are persisted with the departure, so a history push needs no
 * asynchronous write after changing the browser URL. */
export class SourceVisitHistory {
  root = null;
  current;
  cursor = -1;
  total = 0;
  trail = [];
  browserId;
  constructor(monaco) {
    this.monaco = monaco;
  }
  // The workspace stores one authenticated tree address, never the visits
  // themselves. A copied source URL has no owning browser entry or checkpoint.
  checkpoint() {
    if (!this.root || !this.browserId || !this.current) return;
    return {
      root: this.root,
      cursor: this.cursor,
      total: this.total,
      id: this.current.id,
      browserId: this.browserId,
    };
  }
  async resume(saved, browserId, signal) {
    if (this.total || !browserId || saved?.browserId !== browserId || !saved.root) return;
    const { root, cursor, total, id } = saved;
    if (!Number.isSafeInteger(cursor) || !Number.isSafeInteger(total) || cursor < 0 || cursor >= total)
      return;
    const tree = logicalStateIndex(signal);
    const address = key("entry", cursor);
    const positions = sourceHistoryWindow(cursor, total);
    const rows = await tree.getMany(root, [address, ...positions.map((at) => key("label", at))]);
    signal.throwIfAborted();
    const value = rows.get(address);
    if (!value || value.id !== id || value.index !== cursor) return;
    const entry = this.revive(value);
    const trail = positions.map((at) => rows.get(key("label", at)));
    if (trail.some((item, i) => !item || item.index !== positions[i])) return;
    return {
      entry,
      commit: () => {
        signal.throwIfAborted();
        this.root = root;
        this.total = total;
        this.cursor = cursor;
        this.current = entry;
        this.trail = trail;
        this.browserId = browserId;
      },
    };
  }
  visit(link) {
    return { link, id: randomUUID(), index: this.cursor + 1 };
  }
  start(entry) {
    this.current = entry;
    this.cursor = entry.index;
    this.total = entry.index + 1;
    this.trail = [label(entry)];
  }
  locate(lease) {
    const entry = this.current;
    if (!entry || entry.link.range || entry.link.originLine || !lease) return false;
    const offset = entry.link.binding.location.start;
    // A restored camera can be in a different window from the original jump.
    if (offset < lease.start || offset > lease.end) return false;
    entry.link.originLine = lease.firstLine + lease.positions(offset - lease.start).lineNumber - 1;
    this.trail = this.trail.map((item) => (item.index === entry.index ? label(entry) : item));
    return true;
  }
  async read(index, signal) {
    signal.throwIfAborted();
    if (index < 0 || index >= this.total) return;
    if (index === this.cursor) return this.current;
    const address = key("entry", index),
      entry = (await logicalStateIndex(signal).getMany(this.root, [address])).get(address);
    signal.throwIfAborted();
    if (!entry) throw Error("源码历史记录暂不可用");
    return this.revive(entry);
  }
  revive(entry) {
    return {
      ...entry,
      link: {
        ...entry.link,
        ...(entry.link.uri ? { uri: this.monaco.Uri.parse(entry.link.uri) } : {}),
        ...(entry.link.range ? { range: this.monaco.Range.lift(entry.link.range) } : {}),
      },
    };
  }
  async browser(id, signal) {
    signal.throwIfAborted();
    if (!id) return;
    if (id === this.browserId) return this.current;
    if (!this.root) return;
    const address = `browser/${id}`,
      saved = (await logicalStateIndex(signal).getMany(this.root, [address])).get(address);
    signal.throwIfAborted();
    if (!saved) return;
    const entry = await this.read(saved.index, signal);
    // Branching may reuse an ordinal. The old browser visit must not resolve
    // to a new source visit which only happens to occupy that position.
    return entry?.id === saved.id ? entry : undefined;
  }
  async prepare(entry, append, signal) {
    signal.throwIfAborted();
    const tree = logicalStateIndex(signal),
      edits = [
        [key("entry", this.cursor), prepareIndexValue(snapshot(this.current))],
        [key("label", this.cursor), prepareIndexValue(label(this.current))],
      ];
    if (this.browserId)
      edits.push([
        `browser/${this.browserId}`,
        prepareIndexValue({ index: this.cursor, id: this.current.id }),
      ]);
    if (append)
      edits.push(
        [key("entry", entry.index), prepareIndexValue(snapshot(entry))],
        [key("label", entry.index), prepareIndexValue(label(entry))],
      );
    const next = await tree.apply(this.root, edits),
      total = append ? entry.index + 1 : this.total,
      positions = sourceHistoryWindow(entry.index, total),
      labels = await tree.getMany(
        next.root,
        positions.filter((at) => at !== entry.index).map((at) => key("label", at)),
      ),
      trail = positions.map((at) => {
        const value = at === entry.index ? label(entry) : labels.get(key("label", at));
        if (!value) throw Error("源码历史标题暂不可用");
        return value;
      });
    signal.throwIfAborted();
    return {
      commit: () => {
        signal.throwIfAborted();
        this.root = next.root;
        this.current = entry;
        this.cursor = entry.index;
        this.total = total;
        this.trail = trail;
      },
    };
  }
}
