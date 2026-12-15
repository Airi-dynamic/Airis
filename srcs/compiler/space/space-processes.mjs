/**
 * One /proc pass over the current user's processes: identity, working
 * directory, open paths, listening sockets and the few environment markers
 * that tie a process to a docs task. Everything else (holders, previews,
 * orphan browsers, placeholders, exposed services) is derived from it.
 */
import path from "node:path";
import { readFile, readdir, readlink } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { beneathPath } from "./space-util.mjs";

const CLOCK_TICKS = 100;
const ENV_KEYS =
  /^(DOCS_TASK_[A-Z_]+|DOCS_SPACE_LEASE|AIRI_DOCS_[A-Z_]+|CLAUDE_CODE_ENTRYPOINT|CODEX_HOME)$/u;
const BROWSER = /(?:^|\/)(?:chrome|chromium|chromium-browser|headless_shell|chrome-headless-shell)$/u;

async function bootTime(proc) {
  const text = await readFile(path.join(proc, "stat"), "utf8");
  return Number(/^btime (\d+)$/mu.exec(text)[1]) * 1000;
}

function hexAddress(text) {
  const [address, port] = text.split(":");
  const portNumber = parseInt(port, 16);
  if (address.length === 8) {
    const bytes = address
      .match(/../gu)
      .reverse()
      .map((b) => parseInt(b, 16));
    return { address: bytes.join("."), port: portNumber };
  }
  const zero = /^0+$/u.test(address);
  const loopback = address === "00000000000000000000000001000000";
  const mapped = /^0000000000000000FFFF0000/iu.test(address);
  let shown = zero ? "::" : loopback ? "::1" : "ipv6";
  if (mapped) shown = hexAddress(address.slice(24) + ":" + port).address;
  return { address: shown, port: portNumber };
}

/** LISTEN sockets by inode from /proc/net/tcp{,6}. */
export async function listeningSockets({ proc = "/proc" } = {}) {
  const sockets = new Map();
  for (const file of ["tcp", "tcp6"]) {
    const text = await readFile(path.join(proc, "net", file), "utf8").catch(() => "");
    for (const line of text.split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/u);
      if (fields.length < 10 || fields[3] !== "0A") continue;
      sockets.set(fields[9], hexAddress(fields[1]));
    }
  }
  return sockets;
}

export const exposed = (address) => address === "0.0.0.0" || address === "::";

/** Absolute filesystem arguments, with `--flag=value` forms included. */
export function argumentPaths(argv, cwd) {
  const found = [];
  for (const argument of argv.slice(1)) {
    if (!argument || argument.length > 4096) continue;
    const value = argument.startsWith("-") ? /^--?[A-Za-z-]+=(.+)$/u.exec(argument)?.[1] : argument;
    if (!value || /^[a-z]+:\/\//iu.test(value)) continue;
    if (value.startsWith("/") || value.startsWith(".")) found.push(path.resolve(cwd ?? "/", value));
  }
  return found;
}

export async function scanProcesses({ proc = "/proc", uid = process.getuid(), now = Date.now() } = {}) {
  const boot = await bootTime(proc),
    sockets = await listeningSockets({ proc });
  const processes = [];
  for (const name of await readdir(proc)) {
    if (!/^\d+$/u.test(name)) continue;
    const pid = Number(name),
      base = path.join(proc, name);
    try {
      const status = await readFile(path.join(base, "status"), "utf8");
      if (Number(/^Uid:\s+(\d+)/mu.exec(status)?.[1]) !== uid) continue;
      const stat = await readFile(path.join(base, "stat"), "utf8");
      const close = stat.lastIndexOf(")"),
        fields = stat.slice(close + 2).split(" ");
      const argv = (await readFile(path.join(base, "cmdline"), "utf8"))
        .split("\0")
        .filter((a, i, all) => a || i < all.length - 1);
      if (!argv.length) continue; // kernel thread or zombie
      const cwd = await readlink(path.join(base, "cwd")).catch(() => null);
      const env = {};
      const environ = await readFile(path.join(base, "environ"), "utf8").catch(() => "");
      for (const pair of environ.split("\0")) {
        const at = pair.indexOf("=");
        if (at > 0 && ENV_KEYS.test(pair.slice(0, at))) env[pair.slice(0, at)] = pair.slice(at + 1);
      }
      const files = [],
        listen = [];
      for (const fd of await readdir(path.join(base, "fd")).catch(() => [])) {
        const target = await readlink(path.join(base, "fd", fd)).catch(() => null);
        if (!target) continue;
        const socket = /^socket:\[(\d+)\]$/u.exec(target);
        if (socket) {
          if (sockets.has(socket[1])) listen.push(sockets.get(socket[1]));
          continue;
        }
        if (target.startsWith("/")) files.push(target.replace(/ \(deleted\)$/u, ""));
      }
      const startedAt = boot + (Number(fields[19]) / CLOCK_TICKS) * 1000;
      processes.push({
        pid,
        ppid: Number(fields[1]),
        state: fields[0],
        comm: stat.slice(stat.indexOf("(") + 1, close),
        start: fields[19],
        startedAt,
        age: now - startedAt,
        rss: Number(/^VmRSS:\s+(\d+)/mu.exec(status)?.[1] ?? 0) * 1024,
        argv,
        cwd,
        env,
        listen,
        paths: [...new Set([cwd, ...files, ...argumentPaths(argv, cwd)].filter(Boolean))],
      });
    } catch (error) {
      if (!["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code)) throw error;
    }
  }
  return processes;
}

/** Processes whose cwd, open files or path arguments are beneath `target`. */
export function holdersOf(processes, target, { exclude = new Set([process.pid]) } = {}) {
  return processes.filter((p) => !exclude.has(p.pid) && p.paths.some((file) => beneathPath(target, file)));
}

const isBrowser = (p) =>
  BROWSER.test(p.argv[0]) ||
  BROWSER.test(p.comm) ||
  (p.argv[0].includes("/puppeteer/") && /chrome/u.test(p.argv[0]));

/** The directory a static preview serves, or null when it is not a preview. */
export function previewDirectory(p) {
  const preview = p.argv.findIndex((arg) => path.basename(arg) === "playground-preview.mjs");
  if (preview >= 0) {
    const at = p.argv.indexOf("--root", preview + 1);
    return at >= 0 && p.argv[at + 1] ? path.resolve(p.cwd ?? "/", p.argv[at + 1]) : null;
  }
  if (!/^python[\d.]*$/u.test(p.comm) && !/python/u.test(path.basename(p.argv[0]))) return null;
  const args = p.argv.slice(1);
  const module = args.indexOf("-m");
  if (module >= 0 && ["http.server", "SimpleHTTPServer"].includes(args[module + 1])) {
    const flag = args.findIndex((a) => a === "--directory" || a === "-d");
    const inline = args.find((a) => a.startsWith("--directory="));
    const directory = flag >= 0 ? args[flag + 1] : inline?.slice(12);
    return path.resolve(p.cwd ?? "/", directory ?? ".");
  }
  const script = args.find((a) => !a.startsWith("-"));
  if (script && p.listen.length && /preview|serve/iu.test(path.basename(script)))
    return path.dirname(path.resolve(p.cwd ?? "/", script));
  return null;
}

export function placeholderKind(p) {
  const [program, ...args] = p.argv,
    name = path.basename(program);
  if (name === "node" || /^node\d*$/u.test(name)) {
    const at = args.findIndex((a) => a === "-e" || a === "--eval");
    if (
      at >= 0 &&
      /^\s*setInterval\(\s*\(\)\s*=>\s*\{\s*\}\s*,\s*\d+\s*\)\s*;?\s*$/u.test(args[at + 1] ?? "")
    )
      return "node-set-interval";
  }
  if (name === "sleep" && (args[0] === "infinity" || Number(args[0]) >= 86400)) return "sleep";
  if (name === "tail" && args.includes("-f") && args.includes("/dev/null")) return "tail-dev-null";
  return null;
}

/** Group headless browsers into trees rooted at the launcher-facing process. */
export function browserTrees(processes) {
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const roots = processes.filter(
    (p) =>
      isBrowser(p) &&
      !p.argv.some((a) => a.startsWith("--type=")) &&
      !(byPid.get(p.ppid) && isBrowser(byPid.get(p.ppid))),
  );
  return roots.map((root) => {
    const members = [root],
      queue = [root.pid];
    while (queue.length) {
      const parent = queue.shift();
      for (const child of processes)
        if (child.ppid === parent) {
          members.push(child);
          queue.push(child.pid);
        }
    }
    const profile = root.argv.find((a) => a.startsWith("--user-data-dir="))?.slice(16) ?? null;
    const parent = byPid.get(root.ppid);
    return {
      root,
      members,
      profile,
      rss: members.reduce((sum, m) => sum + m.rss, 0),
      // Launchers die without closing Chrome; the tree is then reparented.
      orphan: root.ppid === 1 || !parent,
      headless: root.argv.some((a) => a.startsWith("--headless")) || root.argv[0].includes("/puppeteer/"),
    };
  });
}

/** Descendants first so a parent cannot respawn a killed child. */
export function descendants(processes, pid) {
  const result = [],
    queue = [pid];
  while (queue.length) {
    const parent = queue.shift();
    for (const child of processes)
      if (child.ppid === parent) {
        result.push(child);
        queue.push(child.pid);
      }
  }
  return result;
}

async function sameProcess(p, proc) {
  const stat = await readFile(path.join(proc, String(p.pid), "stat"), "utf8").catch(() => null);
  if (!stat) return false;
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] === p.start;
}

/**
 * TERM a process tree, then KILL survivors after `grace`. Identities are
 * re-verified before each signal, so a recycled pid is never touched.
 */
export async function stopTree(
  members,
  { grace = 10e3, proc = "/proc", signal = process.kill.bind(process) } = {},
) {
  const send = async (p, name) => {
    if (!(await sameProcess(p, proc))) return false;
    try {
      signal(p.pid, name);
      return true;
    } catch (error) {
      if (error.code === "ESRCH") return false;
      throw error;
    }
  };
  for (const p of [...members].reverse()) await send(p, "SIGTERM");
  const deadline = Date.now() + grace;
  let remaining = members;
  while (Date.now() < deadline) {
    const alive = [];
    for (const p of remaining) if (await sameProcess(p, proc)) alive.push(p);
    remaining = alive;
    if (!remaining.length) return { stopped: members.length, killed: 0 };
    await delay(250);
  }
  let killed = 0;
  for (const p of remaining) if (await send(p, "SIGKILL")) killed++;
  return { stopped: members.length - killed, killed };
}

/** The agent, if any, among a process' ancestors; used for attribution. */
export function ancestry(processes, pid, limit = 12) {
  const byPid = new Map(processes.map((p) => [p.pid, p])),
    chain = [];
  for (let current = byPid.get(pid); current && chain.length < limit; current = byPid.get(current.ppid)) {
    chain.push(current);
    if (current.ppid <= 1) break;
  }
  const agentProcess = chain.find(
    (p) =>
      /(?:^|\/)(?:claude|codex)(?:$|\s)/u.test(p.argv[0]) ||
      p.argv.some((a) => /@openai\/codex|anthropic\.claude-code/u.test(a)),
  );
  return {
    agent: agentProcess ? (/codex/u.test(agentProcess.argv.join(" ")) ? "codex" : "claude") : null,
    chain: chain.map((p) => ({ pid: p.pid, command: p.argv.join(" ").slice(0, 240) })),
  };
}
