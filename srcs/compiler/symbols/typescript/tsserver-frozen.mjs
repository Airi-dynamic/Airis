/** Child-only loader for the pinned, read-only tsserver. Keep the original
 * module URL, standard library and package resolution. The compiler process,
 * interactive editors and files in node_modules are untouched. */
import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { applyPatch } from "diff";

const compiler = new URL("./typescript.js", pathToFileURL(process.argv[1]));
const patch = new URL("./tsserver-5.9.3.patch", import.meta.url);
registerHooks({
  load(url, context, nextLoad) {
    if (url !== compiler.href) return nextLoad(url, context);
    const source = applyPatch(readFileSync(compiler, "utf8"), readFileSync(patch, "utf8"));
    if (!source || hash("sha256", source) !== process.env.AIRI_TSSERVER_SOURCE_SHA256)
      throw Error("tsserver compiler differs from the frozen toolchain");
    return { shortCircuit: true, format: "commonjs", source };
  },
});
