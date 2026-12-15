import type { Loader, LoaderContext } from "astro/loaders";
import { prepareCodeHtml, isCodeHtmlPrepared } from "../../render/code/prepare-code-html.mjs";
import { prepareBlockFolds, isBlockHtmlPrepared } from "../../render/content/prepare-block-folds.mjs";

/** Compact rendered HTML before Astro serializes its content store. Repeating
 * full inline palettes in that cache can exceed V8's default heap on long books.
 * The standalone HTML finisher calls the same idempotent implementation. */
export function compactMarkdownLoader(loader: Loader): Loader {
  return {
    ...loader,
    name: `compact-${loader.name}`,
    async load(context: LoaderContext) {
      const compact: LoaderContext["store"]["set"] = (entry) => {
        if (entry.rendered?.html) {
          const html = prepareBlockFolds(prepareCodeHtml(entry.rendered.html), { scope: "fragment" });
          if (html !== entry.rendered.html) entry = { ...entry, rendered: { ...entry.rendered, html } };
        }
        return context.store.set(entry);
      };
      // Upgrade old cached entries too; unchanged Markdown must not retain a huge
      // legacy inline palette until somebody happens to edit its source file.
      for (const id of context.store.keys()) {
        const entry = context.store.get(id);
        if (
          entry?.rendered?.html &&
          (!isCodeHtmlPrepared(entry.rendered.html) || !isBlockHtmlPrepared(entry.rendered.html))
        )
          compact(entry);
      }
      const store = new Proxy(context.store, {
        get(target, key) {
          if (key === "set") return compact;
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await loader.load({ ...context, store });
    },
  };
}
