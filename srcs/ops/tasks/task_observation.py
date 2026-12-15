"""Language-neutral task facts. No observation error may fail business work."""

import math
import threading


class Meter:
    def __init__(self, owner, key):
        self.owner, self.key = owner, key

    def set(self, completed, *, total=None, closed=None):
        with self.owner.guard:
            item = self.owner.meters.get(self.key)
            if item is None:
                return
            next_value = {**item, "completed": completed}
            if total is not None:
                next_value["total"] = total
            if closed is not None:
                next_value["closed"] = closed
            if (
                not self.owner.valid(completed)
                or completed < item["completed"]
                or not self.owner.valid(next_value["total"], True)
                or (
                    next_value["closed"]
                    and next_value["total"] is not None
                    and completed > next_value["total"]
                )
                or (item["closed"] and item["total"] is not None and next_value["total"] != item["total"])
            ):
                self.owner.bad("计量倒退、越界或修改封闭总量；请创建新阶段")
                return
            self.owner.meters[self.key] = next_value
            self.owner.send()

    def add(self, amount=1):
        with self.owner.guard:
            if not self.owner.valid(amount):
                self.owner.bad("增量必须是非负数")
                return
            self.set(self.owner.meters.get(self.key, {}).get("completed", 0) + amount)

    def seal(self, total=None):
        self.set(
            self.owner.meters.get(self.key, {}).get("completed", 0),
            total=self.owner.meters.get(self.key, {}).get("completed", 0) if total is None else total,
            closed=True,
        )


class Observation:
    def __init__(self, label, options, publish, diagnostic, guard=None):
        self.guard = guard or threading.RLock()
        self.publish, self.diagnostic = publish, diagnostic
        self.meters, self.warnings = {}, set()
        self.value = {
            "revision": 1,
            "action": options.get("action") or label,
            "actionId": options.get("action_id") or "",
            "object": options.get("object") or "",
            "capability": options.get("capability") or "unknown",
            "reason": options.get("reason") or "",
            "stage": 0,
        }
        if options.get("unit") or options.get("total") is not None:
            self.meter("processed", unit=options.get("unit") or "项", total=options.get("total"))

    @staticmethod
    def valid(number, nullable=False):
        return (nullable and number is None) or (
            isinstance(number, (int, float))
            and not isinstance(number, bool)
            and math.isfinite(number)
            and number >= 0
        )

    def bad(self, message):
        if message not in self.warnings:
            self.warnings.add(message)
            self.diagnostic(message)

    def snapshot(self):
        return {
            **self.value,
            "action": str(self.value["action"])[:160],
            "actionId": str(self.value["actionId"])[:120],
            "object": str(self.value["object"])[:480],
            "reason": str(self.value["reason"])[:240],
            "meters": [dict(item) for item in self.meters.values()],
        }

    def send(self):
        self.publish(observation=self.snapshot())

    def meter(self, key, *, unit, total=None, closed=None, primary=None):
        if key in self.meters:
            if self.meters[key]["unit"] != unit:
                self.bad("同一计量不能更换单位；请创建新阶段")
            return Meter(self, key)
        if (
            not isinstance(key, str)
            or not isinstance(unit, str)
            or not key
            or not unit
            or len(self.meters) >= 8
            or not self.valid(total, True)
        ):
            self.bad("计量需要名称、单位和有效总量，且每任务最多八项")
            return Meter(self, "")
        self.meters[key] = {
            "key": key,
            "unit": unit,
            "completed": 0,
            "total": total,
            "closed": total is not None if closed is None else closed,
            "primary": not self.meters if primary is None else primary,
        }
        self.value["capability"] = "measured"
        return Meter(self, key)

    def current(self, object, action=None):
        if not isinstance(object, str) or (action is not None and not isinstance(action, str)):
            self.bad("动作和对象必须是文字")
            return
        self.value["object"] = object
        if action is not None:
            self.value["action"] = action
        self.send()

    def opaque(self, reason, object=None):
        if not isinstance(reason, str) or not reason:
            self.bad("不可细分操作必须说明限制原因")
            return
        self.value.update(capability="opaque", reason=reason)
        if object is not None:
            self.value["object"] = object
        self.send()

    def legacy(self, fields):
        if any(
            key in fields and not self.valid(fields[key], key == "total")
            for key in ("completed", "total", "bytes")
        ):
            self.bad("计量必须是有限非负数")
            return False
        if "object" in fields:
            self.value["object"] = fields["object"]
        for source, target in [("detail", "action"), ("capability", "capability"), ("reason", "reason")]:
            if fields.get(source):
                self.value[target] = fields[source]
        primary = self.meters.get("processed")
        if primary and (
            (fields.get("unit") and fields["unit"] != primary["unit"])
            or (fields.get("detail") and fields.get("completed") == 0 and primary["completed"] > 0)
        ):
            self.meters.clear()
            self.value["stage"] += 1
        if "completed" in fields or "total" in fields or fields.get("unit"):
            old = self.meters.get("processed", {})
            total = fields.get("total", old.get("total"))
            completed = fields.get("completed", old.get("completed", 0))
            self.meter("processed", unit=fields.get("unit", old.get("unit", "项")), total=total)
            if self.valid(completed) and self.valid(total, True):
                self.meters["processed"].update(
                    completed=completed,
                    total=total,
                    closed=total is not None
                    and (not old or (old.get("closed") and old.get("total") == total)),
                )
