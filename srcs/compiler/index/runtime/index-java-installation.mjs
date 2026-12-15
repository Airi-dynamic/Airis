/** Restore the formal Java reader's JDK, JDT and pinned source artifacts. */
import path from "node:path";
import { homedir } from "node:os";
import { mkdir, readFile } from "node:fs/promises";
import { installRuntimeArchive } from "../index-runtime-archive.mjs";
import { acquireOriginalSource } from "../../source/inputs/original-source-acquisition.mjs";
import { prepareNodeInstallation } from "./index-node-installation.mjs";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { runCommand } from "../../../platform/process.mjs";

const jdk = {
  "linux-x64": ["x64_linux", "810d3773df7e0d6c4394e4e244b264c8b30e0b05a0acf542d065fd78a6b65c2f"],
  "linux-arm64": ["aarch64_linux", "edf0da4debe7cf475dbe320d174d6eed81479eb363f41e38a2efb740428c603a"],
  "darwin-x64": ["x64_mac", "f803a3f5bce141f23ac699dfcda06a721f4b74f53bacb0f4bbe9bfcad54427d8"],
  "darwin-arm64": ["aarch64_mac", "55a40abeb0e174fdc70f769b34b50b70c3967e0b12a643e6a3e23f9a582aac16"],
};
const base = "https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.9%2B10/";
const distribution = (target) => {
  const [platform, sha256] = jdk[target] ?? [];
  if (!platform) throw Error("JDK 21.0.9 has no declared distribution for " + target);
  const name = `OpenJDK21U-jdk_${platform}_hotspot_21.0.9_10.tar.gz`;
  return { name, url: base + name, sha256 };
};

export async function prepareJavaInstallation(root, manifest, reference, { signal } = {}) {
  const service = manifest.sources.find((source) => source.url.includes("jdt-language-server-1.50.0-"));
  if (!service) return null;
  const host = distribution(process.platform + "-" + process.arch);
  const subdir = process.platform === "darwin" ? "Contents/Home" : "";
  const java = path.join(
    await installRuntimeArchive(
      root,
      { ...host, strip: 1, required: [path.join(subdir, "bin/java"), path.join(subdir, "lib/src.zip")] },
      { signal },
    ),
    subdir,
  );
  const configuration =
    "config_" + (process.platform === "darwin" ? "mac" : "linux") + (process.arch === "arm64" ? "_arm" : "");
  const jdt = await installRuntimeArchive(
    root,
    { ...service, name: path.basename(new URL(service.url).pathname), required: ["plugins", configuration] },
    { signal },
  );
  const node = await prepareNodeInstallation(root, { signal });
  const replacements = [];
  for (const row of manifest.roots) {
    if (row.root.includes("jdk-21.0.9") && row.files.some((file) => file.path === "bin/java"))
      replacements.push({ from: row.root, to: java });
    else if (row.files.some((file) => file.path === "bin/node"))
      replacements.push({ from: row.root, to: node.directory });
    else if (row.files.some((file) => file.path.startsWith("plugins/org.eclipse.equinox.launcher_")))
      replacements.push({ from: row.root, to: jdt });
  }
  if (manifest.mavenSourcePreparation || manifest.sourceExtraction) {
    const directory = path.join(
      homedir(),
      ".local/share/docs-symbol-tools/runtime-cache/java-sources",
      keyOf(reference),
    );
    await mkdir(path.dirname(directory), { recursive: true });
    const release = await acquireCommandInputLock(directory + ".restore.lock", { signal });
    try {
      const archive = await acquireOriginalSource(root, distribution("linux-x64"), { signal });
      await runCommand(
        "python3",
        [
          path.join(root, "srcs/ops/restore_java_runtime.py"),
          "--manifest",
          path.join(root, reference.path),
          "--jdk-archive",
          archive,
          "--output",
          directory,
        ],
        process.env,
        { cwd: root, signal, forwardSignals: true },
      );
      const restored = JSON.parse(await readFile(path.join(directory, "restored.json")));
      replacements.push(...restored.replacements);
    } finally {
      await release();
    }
  }
  return {
    command: path.join(java, "bin/java"),
    replacements,
    sources: [...manifest.sources, { url: host.url, sha256: host.sha256 }],
    configurationDirectory: path.join(jdt, configuration),
  };
}
