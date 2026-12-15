/** Sealed, provenance-bearing Go protobuf inputs. Never runs a generator or edits Git. */
import path from "node:path";
import { readFile, lstat, realpath } from "node:fs/promises";
import { canonical, digest, keyOf } from "../../storage/content-identity.mjs";
import { ContentStore, atomicWrite } from "../../storage/storage-access.mjs";
import { relativePath, hash } from "../symbols-contract.mjs";
import { frozenDirectoryAtRoot } from "../../command/host/frozen-dependency-directories.mjs";
import { sourceInputReader } from "../../source/metadata/source-input-archive.mjs";

const MAX_OUTPUT = 8 * 1024 ** 2,
  MAX_TOTAL = 32 * 1024 ** 2;
function requireValue(condition, message) {
  if (!condition) throw Error("generated Go input: " + message);
}

/** A v2 layout is derived from the frozen source-relative Make recipe, never
 * from an unchecked output prefix. v1 retains its historical gopkg layout. */
export function generatedGoLayout(manifest, recipeText) {
  if (manifest.kind === "frozen-generated-go-protobuf-candidate/1") {
    relativePath(manifest.module, "generated module");
    requireValue(
      manifest.recipe?.file === manifest.module + "/Makefile",
      "recipe differs from historical input",
    );
    return { prefix: manifest.module + "/genpb/" };
  }
  requireValue(manifest.kind === "frozen-generated-go-protobuf-candidate/2", "unsupported manifest format");
  if (manifest.module !== ".") relativePath(manifest.module, "generated module");
  const layout = manifest.layout;
  requireValue(
    layout && Object.keys(layout).sort().join(",") === "outputDirectory,protoDirectory,recipe",
    "invalid recipe layout",
  );
  for (const value of Object.values(layout)) relativePath(value, "recipe layout path");
  requireValue(
    layout.recipe === manifest.recipe?.file && path.posix.basename(layout.recipe) === "Makefile",
    "recipe layout mismatch",
  );
  const directory = path.posix.dirname(layout.recipe);
  requireValue(
    manifest.module === "." || directory === manifest.module || directory.startsWith(manifest.module + "/"),
    "recipe outside module",
  );
  const assignments = [...recipeText.matchAll(/^GENPB_DIR\s*=\s*([^\r\n]+)$/gmu)];
  requireValue(
    assignments.length === 1 && /^\.?\.?\/[A-Za-z0-9_./-]+$/u.test(assignments[0][1].trim()),
    "unrecognized output assignment",
  );
  const output = path.posix.normalize(path.posix.join(directory, assignments[0][1].trim()));
  relativePath(output, "generated output directory");
  requireValue(
    output === layout.outputDirectory &&
      path.posix.normalize(path.posix.join(directory, "../proto")) === layout.protoDirectory &&
      layout.protoDirectory === "proto",
    "layout differs from historical recipe",
  );
  requireValue(
    /^BASE_ROOT=\$\(shell dirname \$\{PWD\}\)\s*$/mu.test(recipeText) &&
      /^PROTO_SRC=\$\(shell ls \$\{BASE_ROOT\}\/proto \| grep proto\)\s*$/mu.test(recipeText) &&
      /protoc -I\$\(BASE_ROOT\)\/proto\s*\\/u.test(recipeText) &&
      recipeText.includes("--go_out=$(GENPB_DIR)") &&
      recipeText.includes("--go-grpc_out=$(GENPB_DIR)") &&
      recipeText.includes("--go-grpc_opt=paths=source_relative $(PROTO_SRC)"),
    "unrecognized source-relative recipe layout",
  );
  return { prefix: output + "/" };
}
async function asset(root, reference, label) {
  requireValue(
    reference && Object.keys(reference).sort().join(",") === "path,sha256",
    "invalid " + label + " reference",
  );
  relativePath(reference.path, label);
  hash(reference.sha256);
  requireValue(reference.path.startsWith("assets/symbol-dependencies/"), "unsafe " + label + " root");
  const target = path.resolve(root, reference.path),
    actualRoot = await realpath(root);
  // A captured input root may share an unchanged asset directory with its
  // predecessor snapshot; only a lease proved by the capture manifest counts.
  const assets = "assets/symbol-dependencies",
    leased = path.join(root, assets);
  const base =
    (await lstat(leased)).isSymbolicLink() && frozenDirectoryAtRoot(leased, root)
      ? await realpath(leased)
      : path.join(actualRoot, assets);
  requireValue(
    (await realpath(target)) === path.resolve(base, path.relative(assets, reference.path)) &&
      (await lstat(target)).isFile(),
    "redirected " + label,
  );
  const bytes = await readFile(target);
  requireValue(
    bytes.length <= 4 * 1024 ** 2 && digest(bytes) === reference.sha256,
    label + " digest mismatch",
  );
  return JSON.parse(bytes);
}

/** The manifest describes a recovered toolchain, not unknown historical plugin versions. */
export async function validateGeneratedGoInputs({ root, store, base, reference, sourceArchive }) {
  const sourceBytes = sourceInputReader({ root, store, archive: sourceArchive });
  requireValue(
    reference && Object.keys(reference).sort().join(",") === "manifest,proof",
    "invalid generated source declaration",
  );
  const manifest = await asset(root, reference.manifest, "manifest"),
    proof = await asset(root, reference.proof, "generation proof");
  requireValue(
    ["frozen-generated-go-protobuf-candidate/1", "frozen-generated-go-protobuf-candidate/2"].includes(
      manifest.kind,
    ) &&
      manifest.project === base.project &&
      manifest.revision === base.revision &&
      manifest.baseSnapshot === base.digest &&
      manifest.recoveredCompilationContext === true &&
      manifest.outputOwnership === "direct-generated-dependency",
    "snapshot or provenance mismatch",
  );
  requireValue(
    proof.kind === "frozen-go-protobuf-deterministic-generation-proof/1" &&
      proof.passed === true &&
      proof.sourceWorktreeModified === false &&
      proof.languageServerStarts === 0 &&
      proof.semanticRpcRequests === 0 &&
      canonical(proof.manifest) === canonical(reference.manifest) &&
      Array.isArray(proof.runs) &&
      proof.runs.length === 2,
    "generation proof does not seal this manifest",
  );
  requireValue(
    manifest.recipe?.file && base.files[manifest.recipe.file]?.hash === manifest.recipe.sha256,
    "recipe differs from historical input",
  );
  const recipe = await store.get(manifest.recipe.sha256);
  requireValue(
    recipe?.toString().includes("--go_opt=paths=source_relative") &&
      recipe.toString().includes("--go-grpc_opt=paths=source_relative"),
    "unrecognized source-relative recipe",
  );
  const { prefix } = generatedGoLayout(manifest, recipe.toString());
  requireValue(
    Array.isArray(manifest.tools) &&
      manifest.tools.length === 3 &&
      Array.isArray(manifest.runtimes) &&
      manifest.runtimes.length <= 64,
    "unsealed generator tools",
  );
  const versions = [
    /^libprotoc (\d+\.\d+\.\d+)$/u,
    /^protoc-gen-go (v\d+\.\d+\.\d+)$/u,
    /^protoc-gen-go-grpc (\d+\.\d+\.\d+)$/u,
  ];
  for (let i = 0; i < 3; i++) {
    const item = manifest.tools[i];
    hash(item.sha256);
    requireValue(
      path.isAbsolute(item.file) && path.isAbsolute(item.command) && versions[i].test(item.version),
      "invalid pinned generator",
    );
  }
  for (const item of manifest.runtimes) {
    hash(item.sha256);
    requireValue(path.isAbsolute(item.file), "invalid pinned generator runtime");
  }
  requireValue(
    Array.isArray(manifest.inputs) && manifest.inputs.length > 0 && manifest.inputs.length <= 131,
    "unbounded or missing proto inputs",
  );
  const locals = new Set(),
    authored = [];
  for (const item of manifest.inputs) {
    relativePath(item.file, "proto input");
    relativePath(item.local, "proto local input");
    hash(item.sha256);
    requireValue(
      Number.isSafeInteger(item.bytes) &&
        item.bytes > 0 &&
        item.bytes <= MAX_OUTPUT &&
        !locals.has(item.local),
      "invalid or duplicate proto input",
    );
    locals.add(item.local);
    if (item.provenance === "exact-historical-git-snapshot") {
      requireValue(
        /^proto\/[A-Za-z0-9_]+\.proto$/u.test(item.file) &&
          item.local === item.file.slice(6) &&
          base.files[item.file]?.hash === item.sha256 &&
          base.files[item.file]?.bytes === item.bytes,
        "proto differs from historical snapshot",
      );
      authored.push(item.local);
    } else {
      requireValue(
        item.provenance === "explicit installed protobuf include; not a historical Git file" &&
          /^google\/protobuf\/(?:any|empty|timestamp)\.proto$/u.test(item.file) &&
          item.local === item.file &&
          path.isAbsolute(item.source),
        "unrecognized external proto input",
      );
      const include = await sourceBytes(item.sha256);
      requireValue(include?.length === item.bytes, "missing or corrupt pinned external proto input");
    }
  }
  requireValue(
    authored.length > 0 &&
      canonical([...authored].sort()) ===
        canonical(
          Object.keys(base.files)
            .filter((name) => /^proto\/[A-Za-z0-9_]+\.proto$/u.test(name))
            .map((name) => name.slice(6))
            .sort(),
        ),
    "missing historical proto inputs",
  );
  requireValue(
    Array.isArray(manifest.outputs) &&
      manifest.outputs.length >= authored.length &&
      manifest.outputs.length <= authored.length * 2,
    "unbounded generated output list",
  );
  const names = new Set(),
    primary = new Set(),
    contents = new Map();
  let total = 0;
  for (const item of manifest.outputs) {
    relativePath(item.file, "generated output");
    hash(item.sha256);
    const match = /^([A-Za-z0-9_]+?)(_grpc)?\.pb\.go$/u.exec(item.file.slice(prefix.length));
    requireValue(
      item.file.startsWith(prefix) &&
        match &&
        authored.includes(match[1] + ".proto") &&
        !names.has(item.file) &&
        item.mode === "100644" &&
        Number.isSafeInteger(item.bytes) &&
        item.bytes > 0 &&
        item.bytes <= MAX_OUTPUT &&
        !Object.hasOwn(base.files, item.file) &&
        !base.opaque.some((value) => value.path === item.file),
      "unsafe, duplicate, unbounded or colliding generated output",
    );
    names.add(item.file);
    if (!match[2]) primary.add(match[1] + ".proto");
    total += item.bytes;
    requireValue(total <= MAX_TOTAL, "generated byte budget exceeded");
    const bytes = await sourceBytes(item.sha256);
    requireValue(bytes?.length === item.bytes, "missing or corrupt generated CAS output");
    const header = bytes.toString("utf8", 0, Math.min(bytes.length, 1024));
    requireValue(
      header.startsWith("// Code generated by protoc-gen-go") &&
        header.includes("// source: " + match[1] + ".proto\n") &&
        header.includes("v" + manifest.tools[0].version.slice("libprotoc ".length)) &&
        header.includes(
          match[2]
            ? manifest.tools[2].version.slice("protoc-gen-go-grpc ".length)
            : manifest.tools[1].version.slice("protoc-gen-go ".length),
        ),
      "generated header disagrees with pinned provenance",
    );
    contents.set(item.file, {
      hash: item.sha256,
      bytes: item.bytes,
      mode: item.mode,
      role: "generated",
      language: "go",
    });
  }
  requireValue(primary.size === authored.length, "missing primary generated outputs");
  for (const run of proof.runs) {
    requireValue(
      canonical(run.outputs) === canonical(manifest.outputs) &&
        Number.isFinite(run.elapsedMs) &&
        run.elapsedMs >= 0 &&
        Array.isArray(run.argv) &&
        run.argv.length === authored.length + 7,
      "non-deterministic generation proof",
    );
    requireValue(
      run.argv[0].startsWith("--proto_path=/") &&
        run.argv[1] === "--plugin=protoc-gen-go=" + manifest.tools[1].command &&
        run.argv[2] === "--plugin=protoc-gen-go-grpc=" + manifest.tools[2].command &&
        run.argv[3].startsWith("--go_out=/") &&
        run.argv[4] === "--go_opt=paths=source_relative" &&
        run.argv[5].startsWith("--go-grpc_out=/") &&
        run.argv[6] === "--go-grpc_opt=paths=source_relative" &&
        canonical(run.argv.slice(7)) === canonical(authored),
      "generation recipe arguments differ",
    );
  }
  return { manifest, contents, prefix };
}

/** A derived address retains all original Git bytes and gives generated files a depth-one owner. */
export async function captureGeneratedGoSnapshot({ root, cache, base, reference, sourceArchive }) {
  const store = new ContentStore(cache),
    checked = await validateGeneratedGoInputs({ root, store, base, reference, sourceArchive });
  const key = keyOf("navigation-generated-go-snapshot/1", base.key, base.digest, reference);
  const { digest: _digest, reused: _reused, ...frozen } = base;
  const snapshot = {
    ...frozen,
    key,
    files: { ...base.files, ...Object.fromEntries(checked.contents) },
    generatedSources: [
      {
        reference,
        baseSnapshot: base.digest,
        module: checked.manifest.module,
        prefix: checked.prefix,
        owner: base.project + ":generated:" + reference.manifest.sha256,
        revision: reference.manifest.sha256,
        ...(checked.manifest.kind.endsWith("/2")
          ? { layout: checked.manifest.layout, provenance: "recovered-pinned-protobuf-context/2" }
          : { provenance: "recovered-pinned-protobuf-context/1" }),
      },
    ],
  };
  const address = await store.put(canonical(snapshot)),
    receipt = path.join(cache, "snapshots", key + ".json");
  let reused = false;
  try {
    reused = JSON.parse(await readFile(receipt, "utf8")).digest === address;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!reused) await atomicWrite(receipt, canonical({ digest: address }));
  return { ...snapshot, digest: address, reused };
}
