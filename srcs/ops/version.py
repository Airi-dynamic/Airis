#!/usr/bin/env python3
"""计算产物版本，并将 Git 大版本起点与提交序号同步到内网对象存储。

  A 大版本    只有人能动：make version ACTION=major 把它 +1，并生成一个只修改
              config/version.yaml 的专门提交。
  B 提交序号  当前 HEAD 在该提交之后的提交数；新大版本提交本身为 0。

推导与校验在 srcs/scripts/config-loader.mjs 的 readVersionState，构建前写入被忽略的
config/version.local.json 随冻结输入进入构建。本脚本只负责查看与推进大版本。

用法：
  python3 srcs/ops/version.py show                     查看当前推导结果
  python3 srcs/ops/version.py sync [--dry-run]         同步已提交的版本状态
  python3 srcs/ops/version.py new-major [--dry-run]    A+1 并生成专门提交
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from version_authority import synchronize  # noqa: E402

from config import node_binary, project_root  # noqa: E402

VERSION_FILE = "config/version.yaml"
_LOADER = "srcs/scripts/config-loader.mjs"


def _node(*args: str):
    """走 Node 统一加载器读写版本状态：YAML 与推导规则只有一处语义。"""
    root = project_root()
    process = subprocess.run(
        [node_binary(), str(root / _LOADER), *args], cwd=root, text=True, capture_output=True
    )
    if process.returncode:
        raise SystemExit(process.stderr.strip() or f"{args[0]} 失败")
    return json.loads(process.stdout)


def _git(*args: str, check: bool = True) -> str:
    root = project_root()
    marker = root / ".registered-site.json"
    if marker.is_file():
        root = Path(json.loads(marker.read_text())["framework"]).resolve()
        if root / ".cache" / "registered-sites" / project_root().name != project_root():
            raise SystemExit("invalid registered framework origin")
    process = subprocess.run(["git", *args], cwd=root, text=True, capture_output=True)
    if check and process.returncode:
        raise SystemExit(process.stderr.strip() or f"git {args[0]} 失败")
    return process.stdout


def show(state=None) -> int:
    state = _node("version") if state is None else state
    release = ".".join(str(state[key]) for key in ("major", "minor", "patch") if state.get(key) is not None)
    print(f"产物版本：{release}" + ("（工作区有未提交改动）" if state["dirty"] else ""))
    print(f"大版本起点：{state['anchor'][:12] or '（无）'}")
    print(f"框架提交：{state['head'][:12] or '（无 .git）'}")
    if state.get("siteHead"):
        print(f"站点提交：{state['siteHead'][:12]}" + ("（有未提交改动）" if state["siteDirty"] else ""))
    return 0


def new_major(dry_run: bool, message: str | None) -> int:
    state = _node("version")
    current = state["major"]
    major = current + 1
    if dry_run:
        print(f"[version] 将推进大版本 {current} → {major}，生成只修改 {VERSION_FILE} 的提交")
        return 0
    # 专门提交只能含版本文件：已暂存的其他改动会混进提交，直接拒绝；
    # 未暂存与未跟踪的改动不受影响，提交只取版本文件这一条路径。
    staged = [name for name in _git("diff", "--cached", "--name-only").splitlines() if name]
    if staged:
        raise SystemExit("暂存区还有其他改动，new-major 只能单独提交版本文件：" + "、".join(staged))
    if _git("status", "--porcelain", "--", VERSION_FILE).strip():
        raise SystemExit(f"{VERSION_FILE} 有未提交改动；先还原它，再运行 make version ACTION=major")
    _node("write-version", json.dumps({"major": major}))
    try:
        _git("commit", "--only", "-m", message or f"Start major version {major}", "--", VERSION_FILE)
    except SystemExit:
        _git("checkout", "--", VERSION_FILE, check=False)
        raise
    state = _node("version")
    print(f"[version] 框架大版本已推进到 {major}，minor 从 0 起算")
    return show(state)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="产物版本 A.B.YYYY-MM-DD-HHMM")
    subparsers = parser.add_subparsers(dest="command", required=True)
    subparsers.add_parser("show", help="查看当前推导出的版本")
    sync = subparsers.add_parser("sync", help="同步对象存储的版本状态")
    sync.add_argument("--dry-run", action="store_true", help="只读取权威并核对候选版本")
    authorize = subparsers.add_parser("authorize", help=argparse.SUPPRESS)
    authorize.add_argument("state")
    authorize.add_argument("--dry-run", action="store_true")
    bump = subparsers.add_parser("new-major", help="大版本 +1，并生成只修改版本文件的专门提交")
    bump.add_argument("--dry-run", action="store_true", help="只报告会怎么动，不写文件、不提交")
    bump.add_argument("--message", help="提交说明；默认 Start major version N")
    args = parser.parse_args(argv)
    if args.command == "show":
        return show()
    try:
        if args.command == "new-major":
            return new_major(args.dry_run, args.message)
        if args.command == "authorize":
            proposed = json.loads(args.state)
            live = _node("version")
            if any(
                proposed.get(key) != live.get(key) for key in ("major", "minor", "anchor", "head", "siteHead")
            ):
                raise ValueError("Git 版本在构建冻结前已改变，请重试")
            synchronize(proposed, preview=args.dry_run)
            return 0
        state = _node("version")
        synchronize(state, preview=args.dry_run)
        return show(state)
    except Exception as error:
        print(f"[version] {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
