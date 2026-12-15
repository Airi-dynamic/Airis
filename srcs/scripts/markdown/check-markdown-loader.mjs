/** Type checking needs frontmatter and schema validation, not a rendered page.
 * Keep Astro's glob inventory, IDs, digest comparison and parseData contract.
 * The entryTypes adapter is a deliberately narrow Astro 5 integration boundary
 * (also used by source-aware-loader); real-glob and CLI tests guard upgrades.
 * No source binding or presentation plugin belongs in this data-only route. */
export function checkMarkdownLoader(loader) {
  return {
    ...loader,
    name: `check-data-${loader.name}`,
    async load(context) {
      if (!(context.entryTypes instanceof Map) || !context.entryTypes.has(".md"))
        throw new Error("Astro check loader requires the entryTypes loader contract");
      const entryTypes = new Map();
      for (const [extension, entry] of context.entryTypes) {
        if (extension !== ".md") {
          entryTypes.set(extension, entry);
          continue;
        }
        if (typeof entry.getEntryInfo !== "function")
          throw new Error("Astro check loader requires Markdown getEntryInfo");
        // Omit the deferred-render key, not just its value: glob tests `in`.
        const { getRenderFunction: _render, contentModuleTypes: _modules, ...metadataEntry } = entry;
        entryTypes.set(extension, {
          ...metadataEntry,
          async getEntryInfo(input) {
            const info = await entry.getEntryInfo(input);
            if (typeof info.body !== "string")
              throw new Error("Astro check loader requires the unrendered Markdown body");
            // Authored-code quality belongs to the compiler. Type checking
            // validates frontmatter only, without repeating that scan.
            return { ...info, body: undefined };
          },
        });
      }
      await loader.load({
        ...context,
        entryTypes,
        // Upgrade legacy check records on the first run, without clearing any
        // cache or retaining their HTML, body, assets or deferred module imports.
        generateDigest: (contents) =>
          context.generateDigest(`check-markdown-metadata/1:${context.generateDigest(contents)}`),
        renderMarkdown() {
          throw new Error("Markdown rendering is unavailable in the check data loader");
        },
      });
    },
  };
}
