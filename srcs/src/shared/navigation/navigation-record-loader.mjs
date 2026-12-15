/** Attach authenticated direct locations to decoded client reference views. */
import { navigationRef } from "./navigation-identity.mjs";
import { navigationRecordLocation } from "./navigation-record-codec.mjs";
const equal = (a, b) => a.hash === b.hash && a.data === b.data && a.bytes === b.bytes;
export class NavigationRecordLoader {
  constructor({ roots = [], transport } = {}) {
    if (!Array.isArray(roots)) throw Error("Invalid navigation record bootstrap");
    if (!transport || typeof transport.load !== "function")
      throw Error("Missing navigation record transport");
    this.transport = transport;
    this.roots = new Map(); // bounded document bootstrap, never a growing route registry
    this.decoding = new WeakMap();
    for (const row of roots) {
      const index = navigationRef(row.index),
        location = navigationRecordLocation(row.location);
      const old = this.roots.get(index.hash);
      if (old && (!equal(old.index, index) || JSON.stringify(old.location) !== JSON.stringify(location)))
        throw Error("Conflicting direct navigation bootstrap");
      this.roots.set(index.hash, {
        index: { hash: index.hash, data: index.data, bytes: index.bytes },
        location,
      });
    }
  }
  route(ref) {
    navigationRef(ref);
    const root = this.roots.get(ref.hash);
    if (root) {
      if (!equal(root.index, ref)) throw Error("Conflicting navigation root identity");
      return root.location; // current sealed root takes precedence over a stale URL hint
    }
    return ref.__airiNavigationRecord ? navigationRecordLocation(ref.__airiNavigationRecord) : null;
  }
  bind(ref) {
    const location = this.route(ref);
    return location ? { ...ref, __airiNavigationRecord: location } : ref;
  }
  async load(ref, signal) {
    const location = this.route(ref);
    if (!location) return null; // main thread still owns embedded/document-local loose selection
    const value = await this.transport.load(ref, location, signal);
    this.decoding.set(value.gzip, value.children);
    return value.gzip;
  }
  afterDecode(value, ref, packed) {
    const children = this.decoding.get(packed);
    this.decoding.delete(packed);
    const edges = [...new Map(value.refs.map((child) => [child.hash, child])).values()].sort((a, b) =>
      a.hash.localeCompare(b.hash),
    );
    if (children && children.length !== edges.length) throw Error("Navigation sidecar edge count differs");
    const locations = new Map(edges.map((edge, i) => [edge.hash, { ref: edge, location: children?.[i] }]));
    const visit = (node) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item);
        return;
      }
      const edge = locations.get(node.hash);
      if (edge && equal(edge.ref, node)) {
        const root = this.roots.get(node.hash);
        if (root && !equal(root.index, node)) throw Error("Conflicting decoded navigation root");
        const location = root?.location ?? edge.location;
        // A loose excerpt has no sidecar. Its project index still receives a
        // protected bootstrap capability; standalone embedded mode has no roots.
        if (location) node.__airiNavigationRecord = location;
      }
      for (const [key, item] of Object.entries(node)) if (key !== "__airiNavigationRecord") visit(item);
    };
    visit(value);
  }
  dispose() {
    this.transport.dispose();
    this.roots.clear();
    this.decoding = new WeakMap();
  }
}
