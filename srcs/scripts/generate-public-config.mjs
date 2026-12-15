#!/usr/bin/env node
import fs from "node:fs";
import { generateDslGlyphs } from "./generate-dsl-glyphs.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { format } from "prettier";
import { loadPublicDefaults } from "./config-runtime.mjs";

const siteRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const projectRoot = path.dirname(siteRoot);
const output = path.join(siteRoot, "src/shared/public-config.generated.ts");
const contents = await format(
  `/* 由 config/public/*.yaml 生成。请勿手改。 */\nexport const GENERATED_PUBLIC_CONFIG = ${JSON.stringify(
    loadPublicDefaults(projectRoot),
    null,
    2,
  )} as const;\n`,
  {
    parser: "typescript",
    printWidth: 110,
    tabWidth: 2,
    semi: true,
    singleQuote: false,
    trailingComma: "all",
    bracketSpacing: true,
    arrowParens: "always",
    endOfLine: "lf",
  },
);

if (process.argv.includes("--check")) {
  if (!fs.existsSync(output) || fs.readFileSync(output, "utf8") !== contents) {
    throw new Error("公开界面配置机器产物已过期；运行 node srcs/scripts/generate-public-config.mjs 更新");
  }
} else if (!fs.existsSync(output) || fs.readFileSync(output, "utf8") !== contents) {
  fs.writeFileSync(output, contents);
}

if (!process.argv.includes("--check")) await generateDslGlyphs();
