"""Command-level facts; internal stages remain responsible for real counters."""

from pathlib import Path


def describe_command(command, stage, cwd):
    tool = Path(command[0]).name
    args = command[1:]
    language = tool.startswith("python") or tool in ("node", "nodejs")
    script = next((a for a in args if a.endswith((".mjs", ".js", ".py"))), None) if language else None
    inline = language and any(a in ("-c", "-e", "--eval") for a in args)
    object = " ".join([str(cwd), script or tool] + ([] if inline else args[:8]))
    native = bool(script and Path(script).name in ("config-loader.mjs", "generate-public-config.mjs"))
    opaque = (not script and tool != "make") or native
    return {
        "revision": 1,
        "actionId": "command.execute",
        "action": f"执行 {stage} · {Path(script).name if script else tool}",
        "object": object[:480],
        "capability": "opaque" if opaque else "aggregate",
        "reason": "配置加载与投影为单次操作，没有内部完成量"
        if native
        else "外部/内联程序未提供结构化实时完成量"
        if opaque
        else "",
        "stage": 0,
        "meters": [],
    }
