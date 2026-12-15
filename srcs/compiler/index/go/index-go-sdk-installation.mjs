/** Official Go 1.23.4 distributions are bootstrap compilers and frozen SDK
 * sources, never a copy of another machine's private installation. Checksums
 * are the release entries from https://go.dev/dl/?mode=json&include=all. */
import path from "node:path";
import { installRuntimeArchive } from "../index-runtime-archive.mjs";

const distributions = {
  "darwin-x64": "6700067389a53a1607d30aa8d6e01d198230397029faa0b109e89bc871ab5a0e",
  "darwin-arm64": "87d2bb0ad4fe24d2a0685a55df321e0efe4296419a9b3de03369dbe60b8acd3a",
  "linux-x64": "6924efde5de86fe277676e929dc9917d466efa02fb934197bc2eba35d5680971",
  "linux-arm64": "16e5017863a7f6071363782b1b8042eb12c6ca4f4cd71528b2123f0a1275b13e",
};
export async function prepareGoSdkInstallation(root, { signal } = {}) {
  const platform = process.platform + "-" + process.arch,
    sha256 = distributions[platform];
  if (!sha256) throw Error("Go 1.23.4 has no declared distribution for " + platform);
  const name = `go1.23.4.${process.platform}-${process.arch === "x64" ? "amd64" : process.arch}.tar.gz`;
  const directory = await installRuntimeArchive(
    root,
    {
      name,
      sha256,
      url: "https://go.dev/dl/" + name,
      // This is the official release download host behind go.dev's redirect.
      // Use it directly while retaining the release URL as the cache identity.
      downloadUrl: "https://dl.google.com/go/" + name,
      strip: 1,
      required: ["bin/go", "VERSION", "src/cmd/asm/internal/asm/parse.go"],
    },
    { signal },
  );
  return {
    directory,
    command: path.join(directory, "bin/go"),
    source: { url: "https://go.dev/dl/" + name, sha256 },
  };
}
