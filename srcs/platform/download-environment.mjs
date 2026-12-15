/** curl, Go and npm do not read macOS's static system proxy configuration.
 * Resolve it only when a download is needed; explicit process settings win. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
export async function downloadEnvironment(environment = process.env) {
  if (
    process.platform !== "darwin" ||
    ["http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].some(
      (name) => environment[name] !== undefined,
    )
  )
    return environment;
  let output;
  try {
    output = (await execute("/usr/sbin/scutil", ["--proxy"], { env: environment })).stdout;
  } catch {
    // A host without readable system settings keeps the normal direct route.
    return environment;
  }
  const setting = (key) => new RegExp("^\\s*" + key + "\\s*:\\s*(.*?)\\s*$", "mu").exec(output)?.[1];
  const additions = {};
  for (const protocol of ["HTTP", "HTTPS"]) {
    if (setting(protocol + "Enable") !== "1") continue;
    const host = setting(protocol + "Proxy"),
      port = setting(protocol + "Port");
    if (!host || !/^\d+$/u.test(port ?? "")) continue;
    const address = host.includes(":") && !host.startsWith("[") ? "[" + host + "]" : host;
    additions[protocol.toLowerCase() + "_proxy"] = `http://${address}:${port}`;
  }
  if (!Object.keys(additions).length) return environment;
  if (environment.no_proxy === undefined && environment.NO_PROXY === undefined) {
    const exceptions = /ExceptionsList\s*:\s*<array>\s*\{([^}]+)\}/u.exec(output)?.[1] ?? "";
    const hosts = [...exceptions.matchAll(/^\s*\d+\s*:\s*(.*?)\s*$/gmu)].map((match) =>
      match[1].replace(/^\*\./u, "."),
    );
    if (hosts.length) additions.no_proxy = hosts.join(",");
  }
  return { ...environment, ...additions };
}
