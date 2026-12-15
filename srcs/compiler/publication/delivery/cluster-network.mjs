import { fileURLToPath } from "node:url";
import { runCommand } from "../../../platform/process.mjs";

const relay = fileURLToPath(new URL("../../../ops/cluster_http.py", import.meta.url));

export function runClusterCommand(urls, command, args, environment, options) {
  urls = [
    ...new Set(
      urls.flatMap((url) => {
        const parsed = URL.parse(url);
        return parsed && ["http:", "https:"].includes(parsed.protocol) ? [parsed.origin] : [];
      }),
    ),
  ];
  if (!urls.length) return runCommand(command, args, environment, options);
  return runCommand(
    "python3",
    ["-B", relay, ...urls.flatMap((url) => ["--url", url]), "--", command, ...args],
    environment,
    options,
  );
}
