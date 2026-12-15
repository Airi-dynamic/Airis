const whitespace = (text, at) => {
  while (/\s/u.test(text[at] ?? "") && at < text.length) at++;
  return at;
};

function valueEnd(text, from) {
  let depth = 0,
    quoted = false,
    escaped = false;
  for (let at = from; at < text.length; at++) {
    const char = text[at];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') {
        quoted = false;
        if (!depth) return at + 1;
      }
    } else if (char === '"') quoted = true;
    else if (char === "[" || char === "{") depth++;
    else if (char === "]" || char === "}") {
      if (!depth) return at;
      if (!--depth) return at + 1;
    } else if (!depth && (char === "," || /\s/u.test(char))) return at;
  }
  if (quoted || depth) throw SyntaxError("Incomplete serialized compiler value");
  return text.length;
}

/** Locate fields in the compiler's own JSON serialization without allocating
 * its unrelated arrays. Selected records still use the standard JSON parser;
 * this cursor does not replace input admission or the serialized wire format. */
function memberStart(text, name) {
  let at = whitespace(text, 0);
  if (text[at++] !== "{") throw SyntaxError("Expected serialized compiler object");
  while ((at = whitespace(text, at)) < text.length && text[at] !== "}") {
    if (text[at] !== '"') throw SyntaxError("Expected serialized compiler field");
    const keyEnd = valueEnd(text, at),
      key = JSON.parse(text.slice(at, keyEnd));
    at = whitespace(text, keyEnd);
    if (text[at++] !== ":") throw SyntaxError("Expected serialized compiler field value");
    at = whitespace(text, at);
    if (key === name) return at;
    at = whitespace(text, valueEnd(text, at));
    if (text[at] === "}") break;
    if (text[at++] !== ",") throw SyntaxError("Expected serialized compiler field separator");
  }
  return null;
}

export function serializedMember(text, name) {
  const at = memberStart(text, name);
  return at === null ? null : text.slice(at, valueEnd(text, at));
}

/** Replace a producer-owned serialized field without materializing the arrays
 * that are already represented by authenticated paged directories. */
export function replaceSerializedMember(text, name, raw) {
  const at = memberStart(text, name);
  return at === null ? text : text.slice(0, at) + raw + text.slice(valueEnd(text, at));
}

export function* serializedArrayValues(text, name) {
  let at = memberStart(text, name);
  if (at === null) return;
  if (text[at++] !== "[") throw SyntaxError("Expected serialized compiler array");
  while ((at = whitespace(text, at)) < text.length) {
    if (text[at] === "]") return;
    const end = valueEnd(text, at);
    yield JSON.parse(text.slice(at, end));
    at = whitespace(text, end);
    if (text[at] === "]") return;
    if (text[at++] !== ",") throw SyntaxError("Expected serialized compiler array separator");
  }
  throw SyntaxError("Incomplete serialized compiler array");
}
