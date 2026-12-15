"""Coverage facts derived from events, never from animations or tool text."""

import math


def valid_observation(value):
    def number(n):
        return isinstance(n, (int, float)) and not isinstance(n, bool) and math.isfinite(n) and n >= 0

    if not isinstance(value, dict) or value.get("revision") != 1:
        return False
    if not isinstance(value.get("action"), str) or not isinstance(value.get("object", ""), str):
        return False
    if not number(value.get("stage", 0)) or not isinstance(value.get("reason", ""), str):
        return False
    meters = value.get("meters", [])
    if not isinstance(meters, list) or len(meters) > 8:
        return False
    return all(
        isinstance(m, dict)
        and isinstance(m.get("key"), str)
        and isinstance(m.get("unit"), str)
        and number(m.get("completed"))
        and (m.get("total") is None or number(m["total"]))
        and isinstance(m.get("closed", False), bool)
        and (not m.get("closed") or (m.get("total") is not None and m["completed"] <= m["total"]))
        for m in meters
    )


def completion_change(before, after):
    """Return progress and the counter responsible for it, without mixing units."""
    prior = before.get("observation", {})
    current = after.get("observation", {})
    old = {m["key"]: m["completed"] for m in prior.get("meters", [])}
    if current.get("stage") != prior.get("stage"):
        old.clear()
    moving = None
    for meter in current.get("meters", []):
        if meter["completed"] > old.get(meter["key"], 0):
            moving = meter["key"]
            if meter.get("primary"):
                break
    advance = moving is not None or any(
        isinstance(after.get(key), (int, float)) and after[key] > (before.get(key) or 0)
        for key in ("completed", "bytes")
    )
    return advance, moving


def coverage_kind(task, children=False):
    if task.get("state") in ("waiting", "queued", "retrying") and task.get("waitingReason"):
        return "waiting"
    if children:
        return "aggregate"
    value = task.get("observation", {})
    if valid_observation(value):
        if value.get("meters"):
            return "measured"
        if value.get("capability") == "opaque" and value.get("reason") and value.get("object"):
            return "opaque"
    if task.get("unit") and isinstance(task.get("completed"), (int, float)):
        return "legacy-measured"
    return "gap"


def summary(task, now):
    gap = task.get("gapSeconds", 0)
    if task.get("gapSince") is not None:
        gap += now - task["gapSince"]
    observation = task.get("observation", {})
    return {
        "id": task.get("id"),
        "label": task.get("label"),
        "action": observation.get("action"),
        "actionId": observation.get("actionId"),
        "object": observation.get("object") or task.get("object"),
        "stage": observation.get("stage", 0),
        "seconds": round(now - task.get("stageStarted", task["started"]), 3),
        "capability": task.get("coverageKind", "gap"),
        "opaqueReason": observation.get("reason"),
        "meters": observation.get("meters", []),
        "gapSeconds": round(gap, 3),
        "longestCompletionQuietSeconds": round(
            max(task.get("longestQuiet", 0), now - task.get("completionAt", task["changed"])), 3
        ),
    }
