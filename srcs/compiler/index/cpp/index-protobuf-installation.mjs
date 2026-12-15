import path from "node:path";
import { readFile } from "node:fs/promises";
import { digest } from "../../storage/content-identity.mjs";
import { installRuntimeArchive } from "../index-runtime-archive.mjs";
import { preparePythonWheels } from "../python/index-python-wheels-installation.mjs";

export function protocDistribution(manifest) {
  const platform = process.platform + "-" + process.arch;
  return platform === "linux-x64" ? manifest : manifest.platforms?.[platform];
}

export async function prepareProtobufInstallation(root, configuration, { signal } = {}) {
  const { sourceAsset, version, pythonVersion } = configuration.protoc;
  if (!sourceAsset || version !== "libprotoc 3.21.7") return null;
  const bytes = await readFile(path.join(root, sourceAsset.path));
  if (digest(bytes) !== sourceAsset.sha256) throw Error("declared Protobuf toolchain asset changed");
  const manifest = JSON.parse(bytes);
  if (!manifest.decoder) return null;
  const distribution = protocDistribution(manifest);
  if (manifest.version !== version || manifest.decoder.version !== pythonVersion || !distribution)
    throw Error("no pinned Protobuf compiler and descriptor decoder for this host");
  const { archive, binarySha256 } = distribution;
  const name = path.basename(new URL(archive.url).pathname);
  const directory = await installRuntimeArchive(
    root,
    { ...archive, name, format: "zip", required: ["bin/protoc", "include/google/protobuf/descriptor.proto"] },
    { signal },
  );
  const command = path.join(directory, "bin/protoc");
  if (digest(await readFile(command)) !== binarySha256)
    throw Error("installed protoc differs from pinned release");
  const decoder = await preparePythonWheels(root, [manifest.decoder], {
    required: ["google/protobuf/__init__.py"],
    signal,
  });
  return {
    command,
    binarySha256,
    includeRoot: path.join(directory, "include"),
    pythonCommand: decoder.command,
  };
}
