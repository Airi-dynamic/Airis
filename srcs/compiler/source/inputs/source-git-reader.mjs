import { spawn } from "node:child_process";

/** Serialized requests share cat-file; buffers contain only the requested blobs. */
export class SourceGitReader {
  constructor(directory) {
    this.child = spawn("git", ["-C", directory, "cat-file", "--batch"], { stdio: ["pipe", "pipe", "pipe"] });
    this.iterator = this.child.stdout[Symbol.asyncIterator]();
    this.buffer = Buffer.alloc(0);
    this.queue = Promise.resolve();
    this.stderr = "";
    this.child.stderr.on("data", (part) => {
      this.stderr = (this.stderr + part).slice(-8192);
    });
    this.child.on("error", (error) => {
      this.error = error;
    });
    this.child.stdin.on("error", (error) => {
      this.error = error;
    });
  }
  async take(count) {
    const out = Buffer.alloc(count);
    let at = 0;
    while (at < count) {
      if (!this.buffer.length) {
        const next = await this.iterator.next();
        if (next.done) throw this.error ?? Error(`git object stream closed: ${this.stderr}`);
        this.buffer = next.value;
      }
      const n = Math.min(count - at, this.buffer.length);
      this.buffer.copy(out, at, 0, n);
      this.buffer = this.buffer.subarray(n);
      at += n;
    }
    return out;
  }
  read(object) {
    if (/[\r\n]/u.test(object)) return Promise.reject(Error("invalid Git object expression"));
    const work = this.queue.then(async () => {
      if (this.error) throw this.error;
      this.child.stdin.write(object + "\n");
      let header = "";
      while (!header.endsWith("\n")) {
        if (header.length > 4096) throw Error("oversized Git object header");
        header += (await this.take(1)).toString();
      }
      if (header.endsWith(" missing\n")) throw Error(`frozen Git source missing: ${object}`);
      const match = /^[a-f0-9]+ blob (\d+)\n$/u.exec(header);
      if (!match || Number(match[1]) > 64 * 1024 * 1024) {
        this.close();
        throw Error("invalid/oversized frozen Git blob");
      }
      const bytes = await this.take(Number(match[1]));
      await this.take(1);
      return bytes;
    });
    this.queue = work.catch(() => {});
    return work;
  }
  close() {
    this.child.stdin.end();
    this.child.kill();
  }
}
