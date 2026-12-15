import { bytePosition } from "../../../shared/source/code-windows.mjs";
import { readonlyLanguageConfiguration } from "./monaco-language-configuration.mjs";
import { monacoColors } from "./monaco-presentation.mjs";
import { MONACO_TOKEN_COLORS, canonicalTokenColor } from "./monaco-palette.mjs";
/** No grammar is run in the browser. A bounded language-slot pool supplies build-time tokens. */
export function installPrecomputedTokens(monaco) {
  const commentLayers = new WeakMap();
  const slots = [],
    styles = new Map();
  const colorIds = new Map(MONACO_TOKEN_COLORS.map((color, i) => [color, i + 3]));
  let dark = true,
    themeDefinitions = 0,
    themeApplications = 0,
    primeCalls = 0,
    primeMs = 0;
  const themes = () => {
    themeDefinitions++;
    for (const [name, base, side] of [
      ["airi-light", "vs", 0],
      ["airi-dark", "vs-dark", 1],
    ])
      monaco.editor.defineTheme(name, {
        base,
        inherit: true,
        colors: monacoColors(side === 1),
        rules: [],
      });
    monaco.editor.setTheme(dark ? "airi-dark" : "airi-light");
    themeApplications++;
  };
  class State {
    constructor(row, revision) {
      this.row = row;
      this.revision = revision;
    }
    clone() {
      return this;
    }
    equals(other) {
      return other instanceof State && other.row === this.row && other.revision === this.revision;
    }
  }
  const styleKey = (tuple) => `airi.${tuple.join(".").replaceAll("#", "").toLowerCase()}`;
  themes();
  const applyColorMap = () =>
    monaco.languages.setColorMap([
      null,
      dark ? "#d4d4d4" : "#000000",
      dark ? "#1e1e1e" : "#ffffff",
      ...MONACO_TOKEN_COLORS,
    ]);
  applyColorMap();
  const prepare = (artifacts) => {
    let changed = false;
    for (const artifact of artifacts)
      for (const tuple of artifact.palette) {
        const key = styleKey(tuple);
        if (!styles.has(key)) {
          styles.set(key, tuple);
          changed = true;
        }
      }
    return changed;
  };
  return {
    prepare,
    foreground(artifact, style) {
      const tuple = artifact.palette[style];
      if (!tuple) return 1;
      const color = colorIds.get(canonicalTokenColor(tuple[dark ? 1 : 0]));
      if (color === undefined) throw Error(`Unknown frozen token color: ${tuple[dark ? 1 : 0]}`);
      return color;
    },
    updateDocumentComments(model, rows) {
      commentLayers.get(model)?.(rows);
    },
    setTheme(isDark) {
      if (dark === isDark) return;
      dark = isDark;
      monaco.editor.setTheme(dark ? "airi-dark" : "airi-light");
      applyColorMap();
      // Foreground/font flags change only for an explicit appearance change. Re-registering
      // the active tokenizer invalidates its states; ordinary mounts never touch global colors.
      for (const slot of slots)
        if (slot.active) {
          slot.refresh();
          slot.prime();
        }
      themeApplications++;
    },
    attach(model, artifact, firstLine = 0) {
      if (!["airi-code/1", "airi-code/2", "airi-code/3"].includes(artifact.abi))
        throw Error("Incompatible code display artifact");
      prepare([artifact]);
      for (const tuple of artifact.palette)
        for (const color of tuple.slice(0, 2))
          if (!colorIds.has(canonicalTokenColor(color))) throw Error(`Unknown frozen token color: ${color}`);
      let slot = slots.find((slot) => !slot.active);
      if (!slot) {
        if (slots.length >= 96) throw Error("Code surface active model budget exceeded");
        slot = { id: `airi-code-${slots.length}`, revision: 0, active: false };
        monaco.languages.register({ id: slot.id });
        slots.push(slot);
      }
      slot.active = true;
      const languageConfiguration = readonlyLanguageConfiguration(artifact.language);
      // Legacy display formats have no lexical roles: do not guess brackets inside strings.
      if (!Array.isArray(artifact.lexical)) languageConfiguration.brackets = [];
      const configuration = monaco.languages.setLanguageConfiguration?.(slot.id, languageConfiguration);
      // Inspect the stored BOM, not a real U+FEFF at the start of a projected
      // buffer. Length summaries also avoid materializing the complete file.
      const bom = model.getValueLength(undefined, true) > model.getValueLength();
      const links = monaco.languages.registerLinkProvider?.(slot.id, {
        provideLinks(candidate, _token) {
          if (candidate !== model) return null;
          return {
            links: (artifact.links ?? []).map((link) => ({
              url: link.url,
              range: {
                ...link.range,
                startLineNumber: link.range.startLineNumber - firstLine,
                startColumn:
                  link.range.startColumn - (bom && link.range.startLineNumber === firstLine + 1 ? 1 : 0),
                endColumn: link.range.endColumn - (bom && link.range.endLineNumber === firstLine + 1 ? 1 : 0),
                endLineNumber: link.range.endLineNumber - firstLine,
              },
            })),
          };
        },
      });
      const revision = ++slot.revision;
      const tokenizer = {
        getInitialState: () => new State(firstLine, revision),
        tokenizeEncoded(_line, state) {
          const shift = (runs) => {
            if (!bom || state.row !== firstLine) return runs;
            const shifted = [];
            for (let at = 0; at < runs.length; at += 2) {
              const start = Math.max(0, runs[at] - 1);
              if (shifted.length && shifted.at(-2) === start) shifted[shifted.length - 1] = runs[at + 1];
              else shifted.push(start, runs[at + 1]);
            }
            return shifted;
          };
          const row = shift(artifact.lines[state.row] ?? []);
          const lexical = shift(artifact.lexical?.[state.row] ?? []);
          // Equal colors may cross lexical boundaries. Union both run tables so strings
          // and comments retain native bracket/word semantics even in monochrome themes.
          const starts = [
            ...new Set([0, ...row.filter((_, i) => i % 2 === 0), ...lexical.filter((_, i) => i % 2 === 0)]),
          ].sort((a, b) => a - b);
          const tokens = new Uint32Array(starts.length * 2);
          const language = monaco.languages.getEncodedLanguageId(slot.id);
          let colorAt = 0,
            lexicalAt = 0;
          for (let at = 0; at < starts.length; at++) {
            const start = starts[at];
            while (colorAt + 2 < row.length && row[colorAt + 2] <= start) colorAt += 2;
            while (lexicalAt + 2 < lexical.length && lexical[lexicalAt + 2] <= start) lexicalAt += 2;
            const tuple = artifact.palette[row[colorAt + 1] ?? 0];
            const foreground = tuple ? colorIds.get(canonicalTokenColor(tuple[dark ? 1 : 0])) : 1;
            const flags = tuple?.[dark ? 3 : 2] ?? 0;
            const lexicalType = lexical[lexicalAt + 1] ?? 0;
            tokens[at * 2] = start;
            tokens[at * 2 + 1] =
              (language | (lexicalType << 8) | (flags << 11) | (foreground << 15) | (2 << 24)) >>> 0;
          }
          return { tokens, endState: new State(state.row + 1, revision) };
        },
      };
      let provider;
      slot.refresh = () => {
        provider?.dispose();
        provider = monaco.languages.setTokensProvider(slot.id, tokenizer);
      };
      slot.refresh();
      monaco.editor.setModelLanguage(model, slot.id);
      // Monaco's viewport heuristic guesses a grammar state using only a few
      // preceding lines. Our compiled state is an exact row address, so that
      // guess can paint unrelated rows (often a monochrome docstring) before
      // background tokenization catches up. Materialize the already-compiled
      // encoded rows before publishing this read-only model; no grammar runs.
      slot.prime = () => {
        if (!model.tokenization?.forceTokenization || !model.getLineCount) return;
        const start = performance.now();
        primeCalls++;
        try {
          model.tokenization.forceTokenization(model.getLineCount());
        } finally {
          primeMs += performance.now() - start;
        }
      };
      let commentDecorations = [];
      const updateDocumentComments = (rows) => {
        const explanations = new Map();
        const source = model.getValue(undefined, true);
        for (const row of rows ?? []) {
          const position = bytePosition(source, row.offset);
          const texts = explanations.get(position.lineNumber) ?? [];
          if (!texts.includes(row.text)) texts.push(row.text);
          explanations.set(position.lineNumber, texts);
        }
        commentDecorations = model.deltaDecorations(
          commentDecorations,
          [...explanations].map(([line, texts]) => ({
            range: {
              startLineNumber: line,
              endLineNumber: line,
              startColumn: model.getLineMaxColumn(line),
              endColumn: model.getLineMaxColumn(line),
            },
            options: {
              description: "document-source-explanation",
              showIfCollapsed: true,
              after: {
                content: "  // " + texts.join(" · "),
                inlineClassName: "airi-source-explanation",
                cursorStops: 2,
              },
            },
          })),
        );
      };
      updateDocumentComments(artifact.docComments);
      commentLayers.set(model, updateDocumentComments);
      let disposed = false;
      const lease = {
        language: slot.id,
        dispose() {
          if (disposed) return;
          disposed = true;
          model.deltaDecorations(commentDecorations, []);
          if (commentLayers.get(model) === updateDocumentComments) commentLayers.delete(model);
          provider.dispose();
          configuration?.dispose();
          links?.dispose();
          slot.active = false;
          slot.refresh = null;
          slot.prime = null;
        },
      };
      try {
        slot.prime();
      } catch (error) {
        lease.dispose();
        throw error;
      }
      return lease;
    },
    paintStats: () => ({ primeCalls, primeMs }),
    stats: () => ({
      active: slots.filter((slot) => slot.active).length,
      slots: slots.length,
      styles: styles.size,
      themeDefinitions,
      themeApplications,
    }),
  };
}
