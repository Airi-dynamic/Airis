import { readFile, readdir } from "node:fs/promises";

/** Private browser tree only. Swapped pages remain part of its working set;
 * PSS avoids charging every shared Chrome/library page once per process. A
 * racing exit or unreadable process cannot train a smaller admission quote. */
export async function minimapBrowserResidency(child, profile) {
  if (process.platform !== "linux" || !child || child.exitCode !== null || child.signalCode !== null) return;
  const stat = async (pid) => {
    const text = await readFile("/proc/" + pid + "/stat", "utf8"),
      fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
    return { start: fields[19], state: fields[0], parent: Number(fields[1]) };
  };
  try {
    const root = await stat(child.pid),
      pending = [{ pid: child.pid }],
      seen = new Set();
    let bytes = 0;
    while (pending.length) {
      const { pid, parent } = pending.pop();
      if (seen.has(pid)) continue;
      seen.add(pid);
      const before = await stat(pid);
      if (before.state === "Z" || (parent !== undefined && before.parent !== parent)) return;
      const text = await readFile("/proc/" + pid + "/smaps_rollup", "utf8");
      const pss = text.match(/^Pss:\s*(\d+)/mu),
        swap = text.match(/^SwapPss:\s*(\d+)/mu);
      if (!pss || !swap) return;
      bytes += (Number(pss[1]) + Number(swap[1])) * 1024;
      const tasks = await readdir("/proc/" + pid + "/task");
      const children = await Promise.all(
        tasks.map((task) => readFile("/proc/" + pid + "/task/" + task + "/children", "utf8")),
      );
      for (const list of children)
        pending.push(
          ...list
            .trim()
            .split(/\s+/u)
            .filter(Boolean)
            .map((value) => ({ pid: Number(value), parent: pid })),
        );
      if ((await stat(pid)).start !== before.start) return;
    }
    // tmpfs files include unmapped IDB/HTTP-cache pages which process PSS
    // cannot see. Charge their allocated blocks to this same lane. Mapped
    // portions may be counted twice, conservatively; never retire them early.
    bytes += (await profile?.residentBytes()) ?? 0;
    if ((await stat(child.pid)).start !== root.start || child.exitCode !== null || child.signalCode !== null)
      return;
    return bytes;
  } catch (error) {
    if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code)) return;
    throw error;
  }
}
