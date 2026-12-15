import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import puppeteer from "puppeteer";
import { ensureChrome } from "../../platform/browser.mjs";

async function openRenderer(browser) {
  const [{ outputFiles }, page] = await Promise.all([
    build({
      entryPoints: [fileURLToPath(new URL("./mermaid-browser.ts", import.meta.url))],
      bundle: true,
      write: false,
      minify: true,
      platform: "browser",
      target: "es2022",
      format: "iife",
      globalName: "infoMermaid",
    }),
    browser.newPage(),
  ]);
  await page.setOfflineMode(true);
  await page.addScriptTag({ content: outputFiles[0].text });
  return page;
}

export function createNodeMermaidRenderer() {
  let browserPromise;
  let pagePromise;
  const renderMermaid = async (source, config) => {
    // One isolated page per batch. Pass document text as data to the editor's renderer.
    browserPromise ??= ensureChrome().then((executablePath) =>
      puppeteer.launch({ executablePath, headless: "shell" }),
    );
    pagePromise ??= browserPromise.then(openRenderer);
    const page = await pagePromise;
    return page.evaluate(
      (text, options) => globalThis.infoMermaid.renderMermaidBrowser(text, options),
      source,
      config,
    );
  };
  renderMermaid.close = async () => {
    if (!browserPromise) return;
    const instance = await browserPromise.catch(() => null);
    await instance?.close();
    browserPromise = undefined;
    pagePromise = undefined;
  };
  return renderMermaid;
}
