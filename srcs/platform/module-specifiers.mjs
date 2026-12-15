import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
let ts;

/** Use TypeScript's module scanner for JS/TS/TSX syntax. A regex that starts
 * at a side-effect import can otherwise eat through the next named import,
 * silently dropping stylesheets or transitive algorithm dependencies. */
export function moduleSpecifiers(source, _file = "module.ts") {
  ts ??= require("typescript");
  return [...new Set(ts.preProcessFile(source, true, true).importedFiles.map((entry) => entry.fileName))];
}
export function relativeModuleSpecifiers(source, file) {
  return moduleSpecifiers(source, file).filter((name) => name.startsWith("."));
}

const cssImports = /@import\s+(?:url\(\s*)?["']([^"']+)["']|url\(\s*["']?([^\s)"']+)["']?\s*\)/g;

export function clientCssSpecifiers(source) {
  return [...source.matchAll(cssImports)]
    .map((match) => match[1] ?? match[2])
    .filter(
      (specifier) =>
        !specifier.startsWith("data:") && !specifier.startsWith("#") && !/^(?:\w+:|\/\/)/.test(specifier),
    );
}
