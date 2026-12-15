#!/usr/bin/env node
/**
 * Called by `make host-env`: marks docs activity, starts the background space
 * governance when it is not running, and prints its one-line hint if any.
 * Must stay cheap and never fail the calling command.
 */
import path from "node:path";
import { readFileSync } from "node:fs";
import { hostResourceDirectory } from "../compiler/execution/resources/host-resource-state.mjs";
import { ensureSpaceSentinel } from "../compiler/space/space-ensure.mjs";

const space = path.join(hostResourceDirectory(), "space");
ensureSpaceSentinel({ space });
try {
  process.stderr.write(readFileSync(path.join(space, "hint.txt"), "utf8"));
} catch {}
