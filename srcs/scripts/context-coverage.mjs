import { readFileSync } from "node:fs";
import path from "node:path";
import {
  documentContextCoverage,
  CONTEXT_COMPATIBILITY_RETIREMENT_NOTICE,
} from "../compiler/document/syntax/document-context-coverage.mjs";
import { loadCollectionConfig } from "./config-runtime.mjs";
import { documentMode } from "./page/document-catalog.mjs";
import {
  collectionDocuments,
  defaultSourceRoot,
  discoverSourceCollections,
} from "./authoring/source/source-collections.mjs";

const args = process.argv.slice(2);
const details = args.includes("--details");
const selected = new Set(args.filter((arg) => arg !== "--details"));
const collections = discoverSourceCollections(defaultSourceRoot, { includeExcluded: true });
for (const id of selected) if (!collections.includes(id)) throw Error(`未知文档集合 ${id}`);

const total = (counts) => Object.values(counts).reduce((sum, count) => sum + count, 0);
const groups = ["sections", "titles", "code"];
let publishableDocuments = 0,
  publishableIssues = 0;
for (const id of collections) {
  if (selected.size && !selected.has(id)) continue;
  const directory = path.join(defaultSourceRoot, id);
  const names = collectionDocuments(directory);
  const config = loadCollectionConfig(directory);
  const counts = Object.fromEntries(
    groups.map((group) => [group, { explained: 0, exempt: 0, missing: 0, invalid: 0 }]),
  );
  let sectionsComplete = 0;
  for (const name of names) {
    const source = readFileSync(path.join(directory, name), "utf8");
    const document = documentContextCoverage(source);
    if (config.previewPublish && documentMode(config, name) === "publish") {
      publishableDocuments++;
      publishableIssues += document.issues.length;
    }
    if (total(document.sections) && document.sections.explained === total(document.sections))
      sectionsComplete++;
    for (const group of groups)
      for (const status of Object.keys(counts[group])) counts[group][status] += document[group][status];
    if (details)
      for (const issue of document.issues) console.log(`${id}/${name}:${issue.line}: ${issue.message}`);
  }
  const format = (counts) =>
    `${counts.explained}/${total(counts)}，豁免 ${counts.exempt}，缺失 ${counts.missing}，无效 ${counts.invalid}`;
  console.log(`${id}（${names.length} 篇，编号 Section 全有导读 ${sectionsComplete} 篇）`);
  console.log(`  编号 Section：${format(counts.sections)}`);
  if (total(counts.titles)) console.log(`  显式标题：${format(counts.titles)}`);
  console.log(`  相邻源码 Context：${format(counts.code)}`);
}
if (!selected.size && publishableDocuments && !publishableIssues)
  console.warn(CONTEXT_COMPATIBILITY_RETIREMENT_NOTICE);
