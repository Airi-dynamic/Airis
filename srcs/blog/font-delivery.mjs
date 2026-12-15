import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

// Only partition the disposable inputs of this build. Public posts and
// previews already have separate workspaces. Send glyph sets, never prose.
export async function partitionBlogFonts(site, workspace, archive, article) {
  const glyphs = (text) => [...new Set(text)].sort().join("");
  const payload = JSON.stringify({ archive: glyphs(archive), article: glyphs(article) });
  const originals = await Promise.all(
    ["src/styles/fonts/manifest.json", "src/styles/reader-fonts.css", "blog/reader.css"].map(async (name) => {
      const file = path.join(site, name);
      return [file, await readFile(file)];
    }),
  );
  try {
    const script = path.join(site, "blog/fonts/subset.py");
    const previous = path.join(workspace, "srcs/src/styles/fonts");
    const child = spawn("uv", ["run", "--script", script, site, previous], {
      stdio: ["pipe", "inherit", "inherit"],
    });
    await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.stdin.on("error", (error) => {
        if (error.code !== "EPIPE") reject(error);
      });
      child.once("close", (code) => (code === 0 ? resolve() : reject(Error("字体分片失败 " + code))));
      child.stdin.end(payload);
    });
  } catch (error) {
    // An offline build can lack the optional font tools. Keep the compiler's
    // normal font manifest and integrity checks intact in this case.
    await Promise.all(originals.map(([file, bytes]) => writeFile(file, bytes)));
    console.warn("[blog] 无法生成字体子集，沿用原字体。", error.message);
  }
}
