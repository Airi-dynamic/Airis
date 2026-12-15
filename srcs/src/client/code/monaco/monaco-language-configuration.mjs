/** Configuration only: token grammars remain build-time inputs. */
export function readonlyLanguageConfiguration(language = "text") {
  const aliases = {
    cpp: "cpp",
    c: "cpp",
    javascript: "js",
    typescript: "js",
    jsx: "js",
    tsx: "js",
    vue: "html",
    py: "python",
    rs: "rust",
    golang: "go",
  };
  const kind = aliases[language] ?? language;
  const code = !["text", "plaintext", "log", "console", "ansi", "output"].includes(kind);
  const brackets = code
    ? [
        ["{", "}"],
        ["[", "]"],
        ["(", ")"],
      ]
    : [];
  if (["html", "xml", "svg", "vue"].includes(kind)) brackets.push(["<", ">"]);
  return {
    brackets,
    wordPattern: ["css", "scss", "less", "html", "xml"].includes(kind)
      ? /(-?\d*\.\d\w*)|([^\s\x60~!@#%^&*()=+[\]{}\\|;:'",.<>/?]+)/g
      : /(-?\d*\.\d\w*)|([^\s\x60~!@#%^&*()=+[\]{}\\|;:'",.<>/?-]+)/g,
  };
}
