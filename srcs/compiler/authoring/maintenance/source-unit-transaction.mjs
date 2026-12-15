/** Serial source-unit adoption. Rollback stores only changed keys and newly
 * added Set members, never copies earlier files or semantic payloads. Nested
 * values must be replaced, or changed through add(); lists are append-only.
 * Active units only add/replace keys. Deletion runs after adoption, avoiding
 * an O(inventory) rebuild just to restore Map/object insertion order. */
export class SourceUnitTransaction {
  constructor() {
    this.active = null;
    this.targets = new WeakMap();
    this.work = {
      transactions: 0,
      committed: 0,
      rolledBack: 0,
      touchedEntries: 0,
      rollbackEntries: 0,
      fullSnapshots: 0,
    };
  }
  remember(target, key, undo) {
    if (!this.active) return;
    let keys = this.active.seen.get(target);
    if (!keys) this.active.seen.set(target, (keys = new Set()));
    if (keys.has(key)) return;
    keys.add(key);
    this.active.undo.push(undo);
    this.work.touchedEntries++;
  }
  object(target = Object.create(null)) {
    const before = (object, key) => {
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      this.remember(object, key, () =>
        descriptor ? Object.defineProperty(object, key, descriptor) : Reflect.deleteProperty(object, key),
      );
    };
    const proxy = new Proxy(target, {
      set(object, key, value) {
        if (Object.hasOwn(object, key) && Object.is(object[key], value)) return true;
        before(object, key);
        return Reflect.set(object, key, value, object);
      },
      deleteProperty: (object, key) => {
        if (this.active) throw Error("active source unit cannot delete keys");
        return Reflect.deleteProperty(object, key);
      },
      defineProperty(object, key, descriptor) {
        before(object, key);
        return Reflect.defineProperty(object, key, descriptor);
      },
    });
    this.targets.set(proxy, target);
    return proxy;
  }
  map(target = new Map()) {
    const before = (key) => {
      const present = target.has(key),
        value = target.get(key);
      this.remember(target, key, () => (present ? target.set(key, value) : target.delete(key)));
    };
    let proxy;
    const bound = new Map();
    const set = (name, value) => {
      if (!target.has(name) || !Object.is(target.get(name), value)) {
        before(name);
        target.set(name, value);
      }
      return proxy;
    };
    const remove = (name) => {
      if (this.active) throw Error("active source unit cannot delete keys");
      return target.delete(name);
    };
    const clear = () => {
      throw Error("source-unit journal does not support bulk clear");
    };
    proxy = new Proxy(target, {
      get(object, key) {
        if (key === "set") return set;
        if (key === "delete") return remove;
        if (key === "clear") return clear;
        const value = Reflect.get(object, key, object);
        if (typeof value !== "function") return value;
        if (!bound.has(key)) bound.set(key, value.bind(object));
        return bound.get(key);
      },
    });
    this.targets.set(proxy, target);
    return proxy;
  }
  add(set, value) {
    if (!set.has(value)) {
      this.remember(set, value, () => set.delete(value));
      set.add(value);
    }
    return set;
  }
  unwrap(value) {
    return this.targets.get(value) ?? value;
  }
  begin(lists = []) {
    if (this.active) throw Error("source-unit transactions cannot overlap");
    const state = { seen: new Map(), undo: [], lists: lists.map((list) => [list, list.length]) };
    this.active = state;
    this.work.transactions++;
    const close = (rollback) => {
      if (this.active !== state) throw Error("source-unit transaction is already closed");
      try {
        if (rollback) {
          for (let i = state.undo.length - 1; i >= 0; i--) state.undo[i]();
          for (const [list, length] of state.lists) list.length = length;
          this.work.rolledBack++;
          this.work.rollbackEntries += state.undo.length;
        } else this.work.committed++;
      } finally {
        this.active = null;
      }
    };
    return { commit: () => close(false), rollback: () => close(true) };
  }
}
