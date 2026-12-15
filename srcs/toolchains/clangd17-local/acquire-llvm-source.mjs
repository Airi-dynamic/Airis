/** Reproduce the existing filtered LLVM input from its exact upstream archive. */
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { acquireOriginalSource } from "../../compiler/source/inputs/original-source-acquisition.mjs";
import { acquireCommandInputLock } from "../../compiler/command/inputs/command-acquisition-lock.mjs";
import { runCommand } from "../../platform/process.mjs";
import { preparePythonRuntime } from "../../compiler/index/python/index-python-installation.mjs";

const recipes = {
  clangd: {
    commit: "888437e1b60011b8a375dd30928ec925b448da57",
    upstream: "7a118101891964893a34796aa00489c5c8fb3bb15a1427d51bc5017842675648",
    filtered: "53dfe63cf0a5e18e20747b47aac16076e6a937808babebacedf2cb56acba6652",
  },
  lexical: {
    commit: "6009708b4367171ccdbf4b5905cb6a803753fe18",
    upstream: "1b0dd2e445ebe7406f4982cb39de02f8c07f19e6ef2182e49164d9e6421dc9ec",
    filtered: "b0151ce0bc58dce3db68903e3089c2a62893e8a461a8595ec58611914e1d3839",
  },
};

async function sha(file) {
  const hash = createHash("sha256");
  try {
    for await (const bytes of createReadStream(file)) hash.update(bytes);
    return hash.digest("hex");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function acquireLlvmSource(root, kind, { signal } = {}) {
  const recipe = recipes[kind];
  const target = path.join(
    root,
    ".cache/native-sources",
    `llvm-${recipe.commit.slice(0, 8)}-build-source.tar.gz`,
  );
  const release = await acquireCommandInputLock(target + ".prepare.lock", { signal });
  let staging;
  try {
    if ((await sha(target)) === recipe.filtered) return target;
    const original = await acquireOriginalSource(
      root,
      {
        name: `llvm-${recipe.commit}-original.tar.gz`,
        url: `https://codeload.github.com/llvm/llvm-project/tar.gz/${recipe.commit}`,
        sha256: recipe.upstream,
      },
      { signal },
    );
    staging = target + ".prepare-" + randomUUID();
    // zlib-ng encodes the same tar bytes differently from the producer's
    // zlib. Reuse the fixed CPython distribution to preserve the archive SHA.
    const python = await preparePythonRuntime(root, { signal });
    await runCommand(
      python.command,
      [
        path.join(root, "srcs/toolchains/clangd17-local/export-source.py"),
        original,
        ...(kind === "lexical" ? ["--lexical"] : []),
        "--output",
        staging,
      ],
      { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      { cwd: root, signal, forwardSignals: true },
    );
    if ((await sha(staging)) !== recipe.filtered) throw Error("filtered LLVM source differs: " + kind);
    await rename(staging, target);
    staging = null;
    return target;
  } finally {
    if (staging) await rm(staging, { force: true });
    await release();
  }
}
