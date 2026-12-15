/** Bounded NDJSON transport. Observation cannot block compiler work. */
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
export const PROGRESS_QUEUE_BYTES = 256 * 1024;
export class ProgressTransport {
  constructor(address, token, { warn = (text) => process.stderr.write(text + "\n") } = {}) {
    Object.assign(this, { address, token, warn });
    this.channel = randomUUID();
    this.sequence = 0;
    this.inflight = [];
    this.queue = [];
    this.updates = new Map();
    this.bytes = 0;
    this.peakBytes = 0;
    this.socket = null;
    this.ready = false;
    this.sending = false;
    this.retry = 0;
    this.timer = null;
    this.warned = false;
    this.oversizeWarned = false;
    this.cooldown = 0;
  }
  send(value) {
    const update = value.type === "update" ? this.updates.get(value.id) : null;
    const event = {
      ...(update ? { ...update.value, ...value } : value),
      channel: this.channel,
      channelSequence: ++this.sequence,
    };
    const text = JSON.stringify({ ...event, token: this.token }) + "\n";
    const size = Buffer.byteLength(text);
    if (size > 4096) {
      if (!this.oversizeWarned)
        this.warn("[进度] 单条事件超过 4KiB，已跳过；后续事件继续上报，工具日志继续保留。");
      this.oversizeWarned = true;
      return;
    }
    if (update) {
      this.bytes -= update.size;
      this.queue.splice(this.queue.indexOf(update), 1);
      this.updates.delete(value.id);
    }
    while (this.bytes + size > PROGRESS_QUEUE_BYTES && this.queue.length) {
      let index = this.queue.findIndex((item) => item.value.type === "update");
      if (index < 0) index = 0;
      const [removed] = this.queue.splice(index, 1);
      this.bytes -= removed.size;
      if (this.updates.get(removed.value.id) === removed) this.updates.delete(removed.value.id);
      if (removed.value.type !== "update" && !this.warned) {
        this.warned = true;
        this.warn("[进度] 事件队列达到预算，已降级聚合；命令结果和原始日志继续保留。");
      }
    }
    const item = { value: event, text, size };
    this.queue.push(item);
    if (event.type === "update") this.updates.set(event.id, item);
    this.bytes += size;
    this.peakBytes = Math.max(this.peakBytes, this.bytes);
    if (this.socket && this.ready) this.pump();
    else if (!this.timer && Date.now() >= this.cooldown) this.connect();
  }
  connect() {
    if (this.socket || !this.queue.length) return;
    const socket = createConnection(this.address);
    this.socket = socket;
    socket.setTimeout(200);
    socket.once("connect", () => {
      if (this.socket !== socket) return;
      socket.setTimeout(0);
      this.ready = true;
      this.retry = 0;
      this.pump();
    });
    const fail = () => {
      if (this.socket !== socket) return;
      socket.destroy();
      this.socket = null;
      this.ready = this.sending = false;
      const retry = this.inflight;
      this.inflight = [];
      for (const item of retry) {
        if (item.value.type === "update" && this.updates.has(item.value.id)) {
          this.bytes -= item.size;
          continue;
        }
        if (item.value.type === "update") this.updates.set(item.value.id, item);
        this.queue.push(item);
      }
      this.queue.sort((a, b) => a.value.channelSequence - b.value.channelSequence);
      if (!this.queue.length) return;
      if (++this.retry <= 3) {
        this.timer = setTimeout(
          () => {
            this.timer = null;
            this.connect();
          },
          [10, 30, 100][this.retry - 1],
        );
      } else {
        if (!this.warned) this.warn("[进度] 通道暂不可用，稍后新事件会重试；命令继续执行，完整输出保留。");
        this.warned = true;
        this.cooldown = Date.now() + 1000;
        this.retry = 0;
        this.queue = [];
        this.updates.clear();
        this.bytes = 0;
      }
    };
    socket.on("error", fail);
    socket.on("timeout", fail);
    socket.on("close", fail);
  }
  pump() {
    const socket = this.socket;
    if (!socket || !this.ready || this.sending) return;
    if (!this.queue.length) {
      socket.unref();
      return;
    }
    socket.ref();
    this.sending = true;
    const batch = [];
    for (let count = 0; count < 32 && this.queue.length; count++) {
      const item = this.queue.shift();
      if (this.updates.get(item.value.id) === item) this.updates.delete(item.value.id);
      batch.push(item);
    }
    this.inflight = batch;
    socket.write(batch.map((item) => item.text).join(""), () => {
      if (this.socket !== socket) return;
      this.bytes -= batch.reduce((sum, item) => sum + item.size, 0);
      this.inflight = [];
      this.sending = false;
      this.pump();
    });
  }
  async flush(timeout = 1000) {
    const until = Date.now() + timeout;
    while ((this.queue.length || this.sending || this.timer) && Date.now() < until)
      await new Promise((resolve) => setTimeout(resolve, 5));
    return !this.queue.length && !this.sending;
  }
  close() {
    clearTimeout(this.timer);
    this.timer = null;
    const socket = this.socket;
    this.socket = null;
    socket?.destroy();
  }
}
let current;
export function sendProgress(value) {
  const address = process.env.DOCS_TASK_SOCKET,
    token = process.env.DOCS_TASK_TOKEN;
  if (!address) return;
  if (!current || current.address !== address || current.token !== token) {
    current?.close();
    current = new ProgressTransport(address, token);
  }
  current.send(value);
}
