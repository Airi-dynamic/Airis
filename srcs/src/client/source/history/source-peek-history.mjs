import { logicalStateIndex } from "../../logical/state/logical-state-store.ts";
import { prepareIndexValue } from "../../../shared/search/index-tree.mjs";
import { SourceReferenceVisits } from "./source-reference-visits.mjs";
import { sourceHistoryWindow } from "./source-history-window.mjs";

const key = (kind, index) => `${kind}/${String(index).padStart(16, "0")}`;
const label = (entry, index) => ({
  index,
  label: entry.historyLabel,
  title: entry.links[0]?.binding?.location?.file ?? entry.name,
});
const snapshot = (entry) => ({
  ...entry,
  visits: entry.visits.root,
  links: entry.links.map((link) => ({ ...link, uri: link.uri.toString() })),
});

/** Only the displayed query is live. Old queries and their current page are
 * immutable local CAS records; their small labels can be read separately.
 * A branch's forward suffix is outside total, without a linear deletion walk.
 * Disposable pages follow the existing reader-state storage lifecycle. */
export class SourcePeekHistory {
  root = null;
  current;
  cursor = -1;
  total = 0;
  trail = [];
  constructor(monaco) {
    this.monaco = monaco;
  }
  start(entry) {
    this.current = entry;
    this.cursor = 0;
    this.total = 1;
    this.trail = [label(entry, 0)];
  }
  async read(index, signal) {
    signal.throwIfAborted();
    if (index === this.cursor) return this.current;
    const address = key("entry", index),
      entry = (await logicalStateIndex(signal).getMany(this.root, [address])).get(address);
    signal.throwIfAborted();
    if (!entry) throw Error("速览历史记录暂不可用");
    return {
      ...entry,
      visits: new SourceReferenceVisits(entry.visits),
      links: entry.links.map((link) => ({
        ...link,
        uri: this.monaco.Uri.parse(link.uri),
        range: this.monaco.Range.lift(link.range),
      })),
    };
  }
  async prepare(entry, index, append, signal) {
    signal.throwIfAborted();
    const tree = logicalStateIndex(signal),
      edits = [[key("entry", this.cursor), prepareIndexValue(snapshot(this.current))]];
    // The first query has no storage dependency. Save its label with the
    // first departure; subsequent departures only update the reading state.
    if (!this.root)
      edits.push([key("label", this.cursor), prepareIndexValue(label(this.current, this.cursor))]);
    if (append)
      edits.push(
        [key("entry", index), prepareIndexValue(snapshot(entry))],
        [key("label", index), prepareIndexValue(label(entry, index))],
      );
    const next = await tree.apply(this.root, edits),
      total = append ? index + 1 : this.total,
      ordered = sourceHistoryWindow(index, total),
      labels = await tree.getMany(
        next.root,
        ordered.filter((at) => at !== index).map((at) => key("label", at)),
      ),
      trail = ordered.map((at) => {
        const value = at === index ? label(entry, at) : labels.get(key("label", at));
        if (!value) throw Error("速览历史标题暂不可用");
        return value;
      });
    signal.throwIfAborted();
    return {
      commit: () => {
        signal.throwIfAborted();
        this.root = next.root;
        this.current = entry;
        this.cursor = index;
        this.total = total;
        this.trail = trail;
      },
    };
  }
}
