/** Presentation facts only. Counters belong to one task/stage and one unit. */
export class Observation {
  constructor(label, options, publish, diagnostic) {
    this.publish = publish;
    this.diagnostic = diagnostic;
    this.meters = new Map();
    this.warnings = new Set();
    this.value = {
      revision: 1,
      action: options.action ?? label,
      actionId: options.actionId ?? "",
      object: options.object ?? "",
      capability: options.capability ?? "unknown",
      reason: options.reason ?? "",
      stage: 0,
    };
    if (options.unit || options.total != null)
      this.meter("processed", { unit: options.unit || "项", total: options.total ?? null });
  }
  bad(message) {
    if (!this.warnings.has(message)) {
      this.warnings.add(message);
      try {
        this.diagnostic(message);
      } catch {
        /* Observation cannot fail work. */
      }
    }
  }
  snapshot() {
    return {
      ...this.value,
      action: String(this.value.action).slice(0, 160),
      actionId: String(this.value.actionId).slice(0, 120),
      object: String(this.value.object).slice(0, 480),
      reason: String(this.value.reason).slice(0, 240),
      meters: [...this.meters.values()].map((m) => ({ ...m })),
    };
  }
  send() {
    this.publish({ observation: this.snapshot() });
  }
  current(object, action) {
    if (typeof object !== "string" || (action !== undefined && typeof action !== "string"))
      return this.bad("动作和对象必须是文字");
    this.value.object = object;
    if (action !== undefined) this.value.action = action;
    this.send();
  }
  opaque(reason, object) {
    if (!reason || typeof reason !== "string") return this.bad("不可细分操作必须说明限制原因");
    this.value.capability = "opaque";
    this.value.reason = reason;
    if (object !== undefined) this.value.object = object;
    this.send();
  }
  meter(key, { unit, total = null, closed = total !== null, primary = this.meters.size === 0 } = {}) {
    if (this.meters.has(key)) {
      if (this.meters.get(key).unit !== unit) this.bad("同一计量不能更换单位；请创建新阶段");
      return this.handle(key);
    }
    if (
      typeof key !== "string" ||
      typeof unit !== "string" ||
      !key ||
      !unit ||
      this.meters.size >= 8 ||
      !this.valid(total, true)
    ) {
      this.bad("计量需要名称、单位和有效总量，且每任务最多八项");
      return { add() {}, set() {}, seal() {} };
    }
    this.meters.set(key, { key, unit, completed: 0, total, closed, primary });
    this.value.capability = "measured";
    return this.handle(key);
  }
  valid(number, nullable = false) {
    return (nullable && number === null) || (Number.isFinite(number) && number >= 0);
  }
  handle(key) {
    const set = (completed, total, closed) => {
      const m = this.meters.get(key);
      if (!m) return;
      const next = {
        ...m,
        completed,
        ...(total !== undefined ? { total } : {}),
        ...(closed !== undefined ? { closed } : {}),
      };
      if (
        !this.valid(completed) ||
        completed < m.completed ||
        !this.valid(next.total, true) ||
        (next.closed && next.total !== null && completed > next.total) ||
        (m.closed && m.total !== null && next.total !== m.total)
      )
        return this.bad("计量倒退、越界或修改封闭总量；请创建新阶段");
      this.meters.set(key, next);
      this.send();
    };
    return {
      add: (amount = 1) =>
        this.valid(amount)
          ? set((this.meters.get(key)?.completed ?? 0) + amount)
          : this.bad("增量必须是非负数"),
      set: (completed, { total, closed } = {}) => set(completed, total, closed),
      seal: (total = this.meters.get(key)?.completed ?? 0) =>
        set(this.meters.get(key)?.completed ?? 0, total, true),
    };
  }
  legacy(fields) {
    if (
      ["completed", "total", "bytes"].some(
        (key) => fields[key] !== undefined && !this.valid(fields[key], key === "total"),
      )
    ) {
      this.bad("计量必须是有限非负数");
      return false;
    }
    if (fields.object !== undefined) this.value.object = fields.object;
    if (fields.detail) this.value.action = fields.detail;
    if (fields.capability) this.value.capability = fields.capability;
    if (fields.reason) this.value.reason = fields.reason;
    const primary = this.meters.get("processed");
    if (
      primary &&
      ((fields.unit && fields.unit !== primary.unit) ||
        (fields.detail && fields.completed === 0 && primary.completed > 0))
    ) {
      // Older producers reset counters between acquisition steps. Give that
      // legacy step a new scope rather than mixing its files with entries.
      this.meters.clear();
      this.value.stage++;
    }
    if (fields.completed !== undefined || fields.total !== undefined || fields.unit) {
      const old = this.meters.get("processed");
      const total = fields.total !== undefined ? fields.total : (old?.total ?? null);
      const completed = fields.completed ?? old?.completed ?? 0;
      this.meter("processed", { unit: fields.unit ?? old?.unit ?? "项", total });
      // Legacy totals can grow while discovery is in progress. Do not claim
      // sealing until the SDK explicitly seals or the legacy task settles.
      const item = this.meters.get("processed");
      if (item && this.valid(completed) && this.valid(total, true))
        this.meters.set("processed", {
          ...item,
          completed,
          total,
          closed: total !== null && (!old || (old.closed && old.total === total)),
        });
    }
  }
}
