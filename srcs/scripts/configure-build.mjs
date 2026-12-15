import path from "node:path";
import { readFile } from "node:fs/promises";
import { configureResources } from "../compiler/execution/resources/resources.mjs";
import { hostResourceDirectory } from "../compiler/execution/resources/host-resource-state.mjs";
import { atomicWrite } from "../compiler/storage/store.mjs";
const profile = process.argv[2] ?? "auto";
if (process.argv.length > 3) throw Error("usage: configure-build.mjs [auto|memory|balanced|speed]");
const file = path.join(hostResourceDirectory(), "build.json");
const previous = await readFile(file, "utf8")
  .then(JSON.parse)
  .catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
const resources = configureResources(profile, undefined, previous);
await atomicWrite(file, JSON.stringify(resources, null, 2) + "\n");
console.log(JSON.stringify(resources, null, 2));
