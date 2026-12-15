export interface DraftRecord {
  id: string;
  scope: string;
  filename: string;
  markdown: string;
  updatedAt: number;
  revision: number;
}
export interface DraftStore {
  list(): Promise<DraftRecord[]>;
  get(id: string): Promise<DraftRecord | undefined>;
  save(
    draft: Pick<DraftRecord, "filename" | "markdown"> & { id?: string },
    expectedRevision: number,
  ): Promise<{ record: DraftRecord; conflict: boolean }>;
  remove(id: string, expectedRevision: number): Promise<boolean>;
  close(): void;
}
const id = () =>
  Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16).padStart(8, "0")).join("");
export function createDraftStore(scope: string, factory?: IDBFactory): DraftStore {
  let connection: Promise<IDBDatabase> | undefined;
  const open = (): Promise<IDBDatabase> => {
    if (connection) return connection;
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      let finished = false;
      const fail = (error: unknown) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        reject(error);
      };
      const timer = setTimeout(() => fail(new Error("草稿库暂时不可用，请重试")), 4000);
      let request: IDBOpenDBRequest;
      try {
        request = (factory || indexedDB).open("airi-info-md-drafts", 1);
      } catch (error) {
        fail(error);
        return;
      }
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore("drafts", { keyPath: "id" });
        store.createIndex("scope", "scope");
      };
      request.onerror = () => fail(request.error);
      request.onblocked = () => fail(new Error("请关闭旧版本编辑器后重试"));
      request.onsuccess = () => {
        if (finished) {
          request.result.close();
          return;
        }
        finished = true;
        clearTimeout(timer);
        request.result.onclose = () => {
          if (connection === pending) connection = undefined;
        };
        request.result.onversionchange = () => {
          request.result.close();
          if (connection === pending) connection = undefined;
        };
        resolve(request.result);
      };
    }).catch((error) => {
      if (connection === pending) connection = undefined;
      throw error;
    });
    connection = pending;
    return pending;
  };
  async function read<T>(get: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("drafts", "readonly"),
        req = get(tx.objectStore("drafts"));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      tx.onabort = () => reject(tx.error || new Error("读取中止"));
    });
  }
  return {
    async list() {
      return ((await read((store) => store.index("scope").getAll(scope))) as DraftRecord[]).sort(
        (a, b) => b.updatedAt - a.updatedAt,
      );
    },
    async get(key) {
      const value = (await read((store) => store.get(key))) as DraftRecord | undefined;
      return value?.scope === scope ? value : undefined;
    },
    async save(draft, expectedRevision) {
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction("drafts", "readwrite"),
          store = tx.objectStore("drafts");
        let result: { record: DraftRecord; conflict: boolean };
        const get = store.get(draft.id || "");
        get.onsuccess = () => {
          const previous = get.result as DraftRecord | undefined;
          const conflict = Boolean(
            draft.id && (!previous || previous.scope !== scope || previous.revision !== expectedRevision),
          );
          const record: DraftRecord = {
            id: !draft.id || conflict ? id() : draft.id,
            scope,
            filename: conflict ? draft.filename.replace(/(\.md)?$/u, " (冲突副本).md") : draft.filename,
            markdown: draft.markdown,
            updatedAt: Date.now(),
            revision: conflict ? 1 : (previous?.revision || 0) + 1,
          };
          store.put(record);
          result = { record, conflict };
        };
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error("保存中止"));
      });
    },
    async remove(key, expectedRevision) {
      const db = await open();
      return new Promise((resolve, reject) => {
        let removed = false;
        const tx = db.transaction("drafts", "readwrite"),
          store = tx.objectStore("drafts"),
          req = store.get(key);
        req.onsuccess = () => {
          if (req.result?.scope !== scope || req.result.revision !== expectedRevision) return;
          store.delete(key);
          removed = true;
        };
        tx.oncomplete = () => resolve(removed);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error("删除中止"));
      });
    },
    close() {
      void connection?.then(
        (db) => db.close(),
        () => {},
      );
      connection = undefined;
    },
  };
}
