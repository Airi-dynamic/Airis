// Cached generated modules live outside the copied tree. Their bare package
// imports must still use the dependency bytes frozen for this command.
import * as module from "node:module";
import { initialize, resolve } from "./frozen-package-resolver.mjs";
const parentURL = new URL("../package.json", import.meta.url).href;
if (typeof module.registerHooks === "function") {
  initialize({ parentURL });
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      // Async ESM hooks never changed ordinary CommonJS require resolution.
      // Preserve that boundary when the synchronous host handles both systems.
      if (context.conditions.includes("require") && !context.conditions.includes("import"))
        return nextResolve(specifier, context);
      return resolve(specifier, context, nextResolve);
    },
  });
} else module.register("./frozen-package-resolver.mjs", import.meta.url, { data: { parentURL } });
