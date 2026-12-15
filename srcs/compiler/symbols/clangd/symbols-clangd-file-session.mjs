/** One main-file AST and one set of issued hierarchy handles per lease. Only
 * the frozen native variant can retire that whole foreground context without
 * exiting. Stock clangd keeps its dynamic FileIndex after didClose. */
import { keyOf } from "../../storage/content-identity.mjs";
export const CLANGD_FILE_SESSION_POLICY = "isolated-main-file/1";
export const CLANGD_ISSUED_HIERARCHY_POLICY = "issued-in-main-file-lease/1";
const familyOf = (method) =>
  method === "textDocument/prepareCallHierarchy" || method.startsWith("callHierarchy/")
    ? "callHierarchy"
    : method === "textDocument/prepareTypeHierarchy" || method.startsWith("typeHierarchy/")
      ? "typeHierarchy"
      : null;

export class ClangdFileSession {
  #pending;
  #closing;
  #closed = false;
  #issued = new Map();
  constructor({ name, uri, text, create, prepare, retire, hierarchyItemPolicy }) {
    if (
      typeof name !== "string" ||
      !name ||
      typeof uri !== "string" ||
      !uri ||
      typeof text !== "string" ||
      typeof create !== "function" ||
      typeof prepare !== "function"
    )
      throw Error("invalid isolated clangd file session");
    if (hierarchyItemPolicy !== undefined && hierarchyItemPolicy !== CLANGD_ISSUED_HIERARCHY_POLICY)
      throw Error("unknown clangd hierarchy item lease policy");
    Object.assign(this, { name, uri, text, create, prepare, retire, hierarchyItemPolicy });
  }
  async #client() {
    if (this.#closed) throw Error("isolated clangd file session is closed");
    this.#pending ??= (async () => {
      const client = await this.create();
      try {
        await this.prepare(client, { name: this.name, uri: this.uri, text: this.text });
      } catch (error) {
        await client.close().catch(() => {});
        throw error;
      }
      return client;
    })();
    const client = await this.#pending;
    if (this.#closed) throw Error("isolated clangd file session closed during preparation");
    return client;
  }
  async open(name) {
    if (name !== this.name) throw Error("cross-file open would contaminate clangd static query context");
    await this.#client();
  }
  #validate(params, method = "") {
    // A foreign URI on an issued hierarchy item is only an index-location
    // hint, not a request to open that main file. Admit the exact original
    // object in its issuer's still-live lease; never transfer archived handles.
    if (this.hierarchyItemPolicy && params?.item !== undefined) {
      const family = familyOf(method);
      if (!family || !method.startsWith(family + "/") || !this.#issued.get(family)?.has(keyOf(params.item)))
        throw Error("clangd hierarchy item was not issued in this main-file lease");
      return;
    }
    const uri = params?.textDocument?.uri ?? params?.item?.uri;
    if (uri !== undefined && uri !== this.uri)
      throw Error("cross-file request would contaminate clangd static query context");
  }
  #remember(method, result) {
    if (!this.hierarchyItemPolicy) return;
    const family = familyOf(method);
    if (!family || result === null || result === undefined) return;
    if (!Array.isArray(result)) throw Error("invalid issued clangd hierarchy response");
    const set = this.#issued.get(family) ?? new Set();
    this.#issued.set(family, set);
    for (const value of result) {
      const item =
        family === "callHierarchy" && method.startsWith("callHierarchy/")
          ? method === "callHierarchy/incomingCalls"
            ? value.from
            : value.to
          : value;
      if (!item || typeof item !== "object" || typeof item.uri !== "string")
        throw Error("invalid issued clangd hierarchy item");
      set.add(keyOf(item));
    }
  }
  async request(method, params, timeout) {
    this.#validate(params, method);
    const result = await (await this.#client()).request(method, params, timeout);
    this.#remember(method, result);
    return result;
  }
  async requestCaptured(method, params, timeout) {
    this.#validate(params, method);
    const capture = await (await this.#client()).requestCaptured(method, params, timeout);
    if (!capture.response?.error) this.#remember(method, capture.response?.result);
    return capture;
  }
  async waitDiagnostics(uri, version, timeout) {
    this.#validate({ textDocument: { uri } });
    return (await this.#client()).waitDiagnostics(uri, version, timeout);
  }
  async close() {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    this.#issued.clear();
    this.#closing = (async () => {
      const client = await this.#pending?.catch(() => null);
      if (!client) return;
      if (this.retire) await this.retire(client, this.uri);
      else await client.close();
    })();
    return this.#closing;
  }
}
