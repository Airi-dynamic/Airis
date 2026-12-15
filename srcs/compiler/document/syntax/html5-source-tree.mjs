import { Parser } from "parse5";
import { htmlSearchAdapter } from "../../../scripts/search/search-html-adapter.mjs";

const json = (value) => (value == null ? null : JSON.stringify(value)),
  parse = (value) => (value == null ? undefined : JSON.parse(value)),
  indexKey = (key) => typeof key === "string" && /^(?:0|[1-9][0-9]*)$/u.test(key);

/** The pinned parse5 parser owns HTML5 repair, templates and source locations.
 * Numeric nodes keep its active stacks independent of the completed tree.
 * Only its original tree-adapter interface is stored in the operation's SQL
 * spool; these nodes never become public document or source capabilities. */
export class Html5SourceTree {
  #ids = new WeakMap();
  constructor(database, signal) {
    this.database = database;
    this.signal = signal;
    database.exec(
      "CREATE TABLE html_nodes(id INTEGER PRIMARY KEY,kind TEXT NOT NULL,name TEXT,namespace TEXT,attrs TEXT,data TEXT,mode TEXT,public_id TEXT,system_id TEXT,location TEXT,parent INTEGER,slot INTEGER,children INTEGER NOT NULL DEFAULT 0,content INTEGER,chunks INTEGER NOT NULL DEFAULT 0); CREATE INDEX html_children ON html_nodes(parent,slot); CREATE TABLE html_text(node INTEGER NOT NULL,ordinal INTEGER NOT NULL,value TEXT NOT NULL,PRIMARY KEY(node,ordinal)) WITHOUT ROWID",
    );
    const row = database.prepare("SELECT * FROM html_nodes WHERE id=?"),
      child = database.prepare("SELECT id FROM html_nodes WHERE parent=? AND slot=?"),
      create = database.prepare(
        "INSERT INTO html_nodes(kind,name,namespace,attrs,data,mode,public_id,system_id) VALUES(?,?,?,?,?,?,?,?)",
      ),
      attach = database.prepare("UPDATE html_nodes SET parent=?,slot=? WHERE id=?"),
      count = database.prepare("UPDATE html_nodes SET children=children+? WHERE id=?"),
      shift = database.prepare("UPDATE html_nodes SET slot=slot+? WHERE parent=? AND slot>=?"),
      field = (name) => database.prepare(`UPDATE html_nodes SET ${name}=? WHERE id=?`),
      attrs = field("attrs"),
      mode = field("mode"),
      location = field("location"),
      content = field("content"),
      doctype = database.prepare("SELECT id FROM html_nodes WHERE parent=? AND kind='doctype' LIMIT 1"),
      setType = database.prepare("UPDATE html_nodes SET name=?,public_id=?,system_id=? WHERE id=?"),
      text = database.prepare("INSERT INTO html_text VALUES(?,?,?)"),
      nextChunk = database.prepare("UPDATE html_nodes SET chunks=chunks+1 WHERE id=?"),
      readText = database.prepare("SELECT value FROM html_text WHERE node=? ORDER BY ordinal");
    this.read = (id) => {
      signal?.throwIfAborted();
      return row.get(id);
    };
    const make = (
      kind,
      name = null,
      namespace = null,
      attributes = null,
      value = null,
      documentMode = null,
    ) => {
      signal?.throwIfAborted();
      return Number(
        create.run(kind, name, namespace, json(attributes), value, documentMode, null, null).lastInsertRowid,
      );
    };
    const append = (parent, node) => {
      const position = this.read(parent).children;
      attach.run(parent, position, node);
      count.run(1, parent);
    };
    const insert = (parent, node, before) => {
      const position = this.read(before).slot;
      shift.run(1, parent, position);
      attach.run(parent, position, node);
      count.run(1, parent);
    };
    const writeText = (node, value) => {
      text.run(node, this.read(node).chunks, value);
      nextChunk.run(node);
    };
    const createText = (value) => {
      const node = make("text");
      writeText(node, value);
      return node;
    };
    this.childId = (parent, slot) => child.get(parent, slot)?.id;
    this.text = (id) => {
      const chunks = [];
      for (const entry of readText.iterate(id)) {
        signal?.throwIfAborted();
        chunks.push(entry.value);
      }
      // Existing search/inline adapters still request a complete individual
      // text field. Construction itself never repeatedly concatenates it.
      return chunks.join("");
    };
    this.adapter = {
      createDocument: () => make("document", null, null, null, null, "no-quirks"),
      createDocumentFragment: () => make("fragment"),
      createElement: (name, namespace, values) => make("element", name, namespace, values),
      createCommentNode: (value) => make("comment", null, null, null, value),
      createTextNode: createText,
      appendChild: append,
      insertBefore: insert,
      setTemplateContent: (template, fragment) => content.run(fragment, template),
      getTemplateContent: (template) => this.read(template).content,
      setDocumentType: (document, name, publicId, systemId) => {
        let node = doctype.get(document)?.id;
        if (node === undefined) {
          node = make("doctype");
          append(document, node);
        }
        setType.run(name, publicId, systemId, node);
      },
      setDocumentMode: (document, value) => mode.run(value, document),
      getDocumentMode: (document) => this.read(document).mode ?? undefined,
      detachNode: (node) => {
        const value = this.read(node);
        if (value.parent !== null) {
          shift.run(-1, value.parent, value.slot + 1);
          count.run(-1, value.parent);
          attach.run(null, null, node);
        }
      },
      insertText: (parent, value) => {
        const previous = this.childId(parent, this.read(parent).children - 1);
        if (previous !== undefined && this.read(previous).kind === "text") writeText(previous, value);
        else append(parent, createText(value));
      },
      insertTextBefore: (parent, value, before) => {
        const previous = this.childId(parent, this.read(before).slot - 1);
        if (previous !== undefined && this.read(previous).kind === "text") writeText(previous, value);
        else insert(parent, createText(value), before);
      },
      adoptAttributes: (node, values) => {
        const current = parse(this.read(node).attrs),
          names = new Set(current.map((value) => value.name));
        for (const value of values) if (!names.has(value.name)) current.push(value);
        attrs.run(json(current), node);
      },
      getFirstChild: (node) => this.childId(node, 0),
      getChildNodes: (node) => this.children(node),
      getParentNode: (node) => this.read(node).parent,
      getAttrList: (node) => parse(this.read(node).attrs),
      getTagName: (node) => this.read(node).name,
      getNamespaceURI: (node) => this.read(node).namespace,
      getTextNodeContent: (node) => this.text(node),
      getCommentNodeContent: (node) => this.read(node).data,
      getDocumentTypeNodeName: (node) => this.read(node).name,
      getDocumentTypeNodePublicId: (node) => this.read(node).public_id,
      getDocumentTypeNodeSystemId: (node) => this.read(node).system_id,
      isTextNode: (node) => this.read(node).kind === "text",
      isCommentNode: (node) => this.read(node).kind === "comment",
      isDocumentTypeNode: (node) => this.read(node).kind === "doctype",
      isElementNode: (node) => this.read(node).kind === "element",
      setNodeSourceCodeLocation: (node, value) => location.run(json(value), node),
      getNodeSourceCodeLocation: (node) => parse(this.read(node).location),
      updateNodeSourceCodeLocation: (node, value) =>
        location.run(json({ ...parse(this.read(node).location), ...value }), node),
    };
    // Parser is the same pinned implementation called by parseFragment. Its
    // tokenizer accepts successive source chunks and preserves absolute offsets.
    this.parser = Parser.getFragmentParser(null, { treeAdapter: this.adapter, sourceCodeLocationInfo: true });
  }
  children(id, parent, count) {
    // parse5 needs array indexing/lastIndexOf/find. The normal source/search
    // consumers also iterate children. A proxy supplies that exact sequence
    // without constructing an array of every completed sibling.
    return new Proxy([], {
      get: (target, key) => {
        if (key === "length") return count ?? this.read(id).children;
        if (indexKey(key)) {
          const child = this.childId(id, Number(key));
          return child === undefined ? undefined : parent ? this.view(child, parent) : child;
        }
        return Reflect.get(target, key);
      },
      has: (target, key) =>
        indexKey(key) ? Number(key) < (count ?? this.read(id).children) : Reflect.has(target, key),
    });
  }
  write(chunk, last = false) {
    this.signal?.throwIfAborted();
    this.parser.tokenizer.write(chunk, last);
  }
  finish() {
    const root = this.parser.getFragment();
    this.parser = null;
    return this.view(root);
  }
  id(node) {
    return this.#ids.get(node);
  }
  view(id, parent = null) {
    const row = this.read(id),
      node = {
        nodeName:
          row.kind === "element"
            ? row.name
            : {
                document: "#document",
                fragment: "#document-fragment",
                text: "#text",
                comment: "#comment",
                doctype: "#documentType",
              }[row.kind],
      };
    this.#ids.set(node, id);
    if (["document", "fragment", "element"].includes(row.kind)) {
      // Views are created only after the parser has closed this tree. Keep
      // one lazy child sequence on the current path; its immutable length
      // needs no SQL lookup per child. The parser adapter above still reads
      // dynamic lengths while HTML5 repair can insert or detach nodes.
      let children;
      Object.defineProperty(node, "childNodes", {
        enumerable: true,
        get: () => (children ??= this.children(id, node, row.children)),
      });
    }
    if (row.kind === "element") {
      Object.assign(node, {
        tagName: row.name,
        namespaceURI: row.namespace,
        attrs: parse(row.attrs),
        parentNode: parent,
      });
      if (row.content !== null)
        Object.defineProperty(node, "content", { enumerable: true, get: () => this.view(row.content) });
    } else if (row.kind === "text") Object.assign(node, { value: this.text(id), parentNode: parent });
    else if (row.kind === "comment") Object.assign(node, { data: row.data, parentNode: parent });
    else if (row.kind === "doctype")
      Object.assign(node, {
        name: row.name,
        publicId: row.public_id,
        systemId: row.system_id,
        parentNode: parent,
      });
    if (row.location !== null) node.sourceCodeLocation = parse(row.location);
    return node;
  }
  locators() {
    return {
      adapter: htmlSearchAdapter,
      pathOf: (node, owner) => {
        const path = [],
          target = this.id(owner);
        let id = this.id(node);
        while (id !== target) {
          const row = this.read(id);
          path.push(row.slot);
          id = row.parent;
        }
        return path.reverse();
      },
    };
  }
}
