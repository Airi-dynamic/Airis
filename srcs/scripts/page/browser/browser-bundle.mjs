import { build } from "esbuild";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

const readText = (file) => readFile(file, "utf8");

// A lockfile can contain several versions of a package. Follow the actual
// input paths from this output, including nested installations. Tree-shaken
// modules and build tools do not contribute notices to a reader download.
async function packageNotices(outputs, cwd) {
  const owners = new Set();
  for (const output of Object.values(outputs)) {
    for (const [file, input] of Object.entries(output.inputs)) {
      if (!input.bytesInOutput) continue;
      const dir = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//u.exec(
        path.resolve(cwd, file).split(path.sep).join("/"),
      )?.[1];
      if (dir) owners.add(dir);
    }
  }
  const groups = new Map();
  const packages = await Promise.all(
    [...owners].map(async (dir) => {
      const pkg = JSON.parse(await readText(path.join(dir, "package.json")));
      const files = (await readdir(dir, { withFileTypes: true }))
        .filter(
          (item) =>
            item.isFile() && /^(?:licen[cs]e|notice|copying|thirdpartynotices)(?:[.-]|$)/iu.test(item.name),
        )
        .map((item) => item.name)
        .sort();
      const texts = await Promise.all(files.map((name) => readText(path.join(dir, name))));
      return [pkg.name + " " + pkg.version, texts.join("\n").trim() || pkg.license || ""];
    }),
  );
  for (const [name, text] of packages) {
    if (!groups.has(text)) groups.set(text, new Set());
    groups.get(text).add(name);
  }
  return [...groups].map(([text, names]) => [...names].sort().join(", ") + "\n" + text).sort();
}

/** Keep the notices with the bytes even in compressed workers and standalone HTML. */
export async function browserBundle(options, extraNotices = []) {
  const result = await build({ ...options, write: false, metafile: true });
  const { outputFiles, metafile } = result;
  const script = outputFiles.find((file) => file.path === "<stdout>" || file.path.endsWith(".js"));
  const notices = [
    ...(await packageNotices(metafile.outputs, options.absWorkingDir ?? process.cwd())),
    ...(await Promise.all(extraNotices.map(readText))),
  ];
  const content = notices
    .join("\n\n")
    .replaceAll("*/", "*\\/")
    .replace(/<\/script/giu, "<\\/script");
  return {
    javascript: script.text.trim() + (content ? "\n/*! Third-party notices\n" + content + "\n*/" : ""),
    stylesheet: outputFiles.find((file) => file.path.endsWith(".css"))?.text ?? "",
  };
}
