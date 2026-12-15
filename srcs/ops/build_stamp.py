#!/usr/bin/env python3
"""构建执行记录和发布去重。

构建及产物校验始终交给编译器；本记录不授权 Make 跳过这两步。
发布去重在构建及输出身份校验成功后使用，并绑定 compiler generation。
源码元数据包含 inode、ctime、mtime 和大小；内容正确性由编译器保证。
"""

from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from config import load_collections, load_config, node_binary, project_root  # noqa: E402

VERSION = 3
STAMP_NAME = ".build-stamp.json"
_DOCUMENT_OUTPUT = None
# 参与指纹的输入根（相对项目根）。构建产物、缓存、依赖一律不在其中：
# 它们要么由这些输入生成，要么与本项目无关。
INPUT_ROOTS = (
    "docs",
    "assets",
    "project.yaml",
    "symbols.lock.json",
    "config",
    "README.md",
    "Makefile",
    "make",
    "srcs",
    "PROJECTS",
)
# 遍历时跳过的目录名：缓存、依赖、产物与版本库元数据。
SKIP_DIRECTORIES = frozenset(
    {"node_modules", "__pycache__", ".git", ".cache", "dist", "attic", ".astro", ".astro-dev"}
)
# 各角色的产物齐备判据：只有这些文件确实在本地，跳过才成立。
ARTIFACT_PROBES = ("index.html", "full-text-index.json")


def _config():
    return load_config()


def _dist_root() -> Path:
    if _DOCUMENT_OUTPUT is not None:
        return _DOCUMENT_OUTPUT
    override = os.environ.get("AIRI_COMPILER_OUTPUT_ROOT")
    return Path(override) if override else project_root() / load_config()["site"]["distRoot"]


def stamp_path() -> Path:
    return _dist_root() / STAMP_NAME


def _walk(root: Path):
    """按稳定顺序产出 (相对路径, stat)，跳过缓存与依赖目录。"""
    if root.is_file():
        yield root.name, root.lstat()
        return
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(
            name
            for name in dirnames
            if name not in SKIP_DIRECTORIES and (not name.startswith(".") or dirpath == str(root))
        )
        for name in sorted(filenames):
            path = Path(dirpath) / name
            try:
                info = path.lstat()
            except OSError:
                continue
            if not os.path.isfile(path):
                continue
            yield path.relative_to(root).as_posix(), info


def _digest(entries) -> str:
    digest = hashlib.sha256()
    for line in entries:
        digest.update(line.encode("utf-8"))
        digest.update(b"\n")
    return digest.hexdigest()


def _collection_of(relative: str, collections) -> str:
    """把 src 下的相对路径归到集合 id；归不进去的按第一层目录归组。"""
    best = None
    for identifier in collections:
        if relative == identifier or relative.startswith(identifier + "/"):
            if best is None or len(identifier) > len(best):
                best = identifier
    if best is not None:
        return best
    return relative.split("/", 1)[0]


def compiler_source_inputs(root):
    helper = root / "srcs/compiler/publication/inputs/publication-inputs.mjs"
    if not helper.is_file():
        helper = root / "srcs/compiler/publication-inputs.mjs"
    if not helper.is_file():
        return None  # Bootstrap/legacy checkout retains the conservative survey.
    result = subprocess.run([node_binary(), str(helper)], cwd=root, text=True, capture_output=True)
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or "publication input closure failed")
    files = json.loads(result.stdout)
    return None if files is None else {Path(file) for file in files}


def _input_entries(root, name, observed):
    base = root / name
    if name == "PROJECTS" and observed is not None:
        return []  # Frozen revisions are proved by sources + compiler, not checkout mtimes.
    if observed is not None and name == "srcs":
        selected = {file for file in observed if file.is_relative_to(base)}
        if (base / "src").is_dir():
            selected.update(base / "src" / relative for relative, _ in _walk(base / "src"))
        entries = []
        for file in sorted(selected):
            relative = file.relative_to(base).as_posix()
            try:
                info = file.lstat()
            except FileNotFoundError:
                entries.append(f"{relative}|missing")
                continue
            entries.append(
                f"{relative}|{info.st_dev}|{info.st_ino}|{info.st_ctime_ns}|{info.st_mtime_ns}|{info.st_size}"
            )
        return entries
    return [
        f"{relative}|{info.st_dev}|{info.st_ino}|{info.st_ctime_ns}|{info.st_mtime_ns}|{info.st_size}"
        for relative, info in _walk(base)
    ]


def survey() -> dict:
    """一次 stat 遍历，得出全局指纹、各输入根与各集合的指纹。"""
    root = project_root()
    observed = compiler_source_inputs(root)
    roots: dict[str, dict] = {}
    for name in INPUT_ROOTS:
        base = root / name
        if not base.exists():
            continue
        entries = _input_entries(root, name, observed)
        if not entries:
            continue
        roots[name] = {"d": _digest(entries), "n": len(entries)}
    collections = sorted(entry["id"] for entry in load_collections())
    buckets: dict[str, list[str]] = {}
    for name in (_config()["site"]["srcRoot"], "config/source-locks"):
        if not (root / name).exists():
            continue
        for relative, info in _walk(root / name):
            buckets.setdefault(_collection_of(relative, collections), []).append(
                f"{name}/{relative}|{info.st_dev}|{info.st_ino}|{info.st_ctime_ns}|{info.st_mtime_ns}|{info.st_size}"
            )
    scaled = {bucket: {"d": _digest(lines), "n": len(lines)} for bucket, lines in sorted(buckets.items())}
    fingerprint = _digest(f"{name}:{info['d']}" for name, info in sorted(roots.items()))
    return {"fp": fingerprint, "roots": roots, "collections": scaled}


def read_stamp() -> dict | None:
    path = stamp_path()
    if not path.is_file():
        return None
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(record, dict) or record.get("v") != VERSION:
        return None
    return record


def write_stamp(record: dict) -> None:
    path = stamp_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    # 单行 JSON：这个文件不为阅读设计，缩进只是体积与 diff 噪音。
    payload = json.dumps(record, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(payload + "\n", encoding="utf-8")
    os.replace(temporary, path)


def _now() -> float:
    return datetime.datetime.now().timestamp()


def _stamp_time(value) -> str:
    if not isinstance(value, (int, float)):
        return "（无记录）"
    return datetime.datetime.fromtimestamp(value).strftime("%Y-%m-%d %H:%M:%S")


def _scope_collections(args: str) -> list[str]:
    """从参数串里取本次覆盖的集合；没写 --collection 就是全部可发布集合。"""
    names = []
    tokens = args.split()
    for index, token in enumerate(tokens):
        if token == "--collection" and index + 1 < len(tokens):
            names.append(tokens[index + 1])
        elif token.startswith("--collection="):
            names.append(token.split("=", 1)[1])
    return names


def missing_artifacts(args: str) -> list[str]:
    """产物齐备性：集合目录里有文件、站点入口与全文索引还在、CLI 产物还在。"""
    dist = _dist_root()
    pending = []
    if not dist.is_dir():
        return [f"产物目录 {dist.name}/ 不存在"]
    if _DOCUMENT_OUTPUT is not None:
        policy = json.loads((dist / ".publication.json").read_bytes())
        batch = policy.get("documentBatch")
        if not batch or batch.get("schema") != "DocumentReleaseResources/1":
            return ["缺少显式文档批次资源清单"]
        required = [batch["indexFile"], batch["releaseFile"]]
        required += [name[:-3] + ".html" for name in batch["documents"]]
        required += [name + "/" + batch["indexFile"] for name in batch["collections"]]
        return [name + " 缺失" for name in required if not (dist / name).is_file()]
    names = _scope_collections(args)
    if not names:
        frozen = dist / ".publication.json"
        names = (
            sorted(json.loads(frozen.read_text(encoding="utf-8"))["collections"])
            if frozen.is_file()
            else sorted(entry["id"] for entry in load_collections())
        )
    for name in names:
        local = dist / name
        if not local.is_dir() or not any(path.is_file() for path in local.rglob("*")):
            pending.append(f"{name}/ 本地产物缺失")
    for probe in ARTIFACT_PROBES:
        if not (dist / probe).is_file():
            pending.append(f"{probe} 缺失")
    return pending


def _compiler_generation():
    config = _config()
    cache = config["site"].get("buildCacheDir", ".cache/site")
    dist = str(_dist_root().resolve())
    identity = hashlib.sha256(dist.encode()).hexdigest()[:16]
    state = project_root() / cache / "compiler" / identity / "state.json"
    try:
        return json.loads(state.read_text(encoding="utf-8")).get("generation")
    except (OSError, ValueError):
        return None


def _role_inputs(role):
    """Publish dedup binds the committed artifact, never a new live revision."""
    if role != "publish":
        return survey()
    from publication_manifest import committed_receipt, owned_outputs

    inputs = committed_receipt(project_root(), _config(), output_root=_dist_root())
    receipt = inputs["receipt"]
    controls = receipt["root"].get("controlOutputs")
    # committed_receipt authenticated these control hashes against their CAS
    # bytes already. Full output ownership is irrelevant to this identity.
    expected = (controls if controls is not None else owned_outputs(inputs, receipt["root"]))[
        ".publication.json"
    ]
    return {
        "fp": _digest(["frozen-publication/1", receipt["generation"], expected]),
        "roots": {},
        "collections": {},
        "generation": receipt["generation"],
    }


def _changed_roots(record: dict, current: dict) -> list[str]:
    """哪些输入根与上次记录不同——只用来解释「为什么这次不跳过」。"""
    previous = record.get("roots") or {}
    names = sorted(set(previous) | set(current["roots"]))
    changed = []
    for name in names:
        before = previous.get(name) or {}
        after = current["roots"].get(name) or {}
        if before.get("d") != after.get("d"):
            counts = f"{before.get('n', 0)} → {after.get('n', 0)} 个文件"
            changed.append(f"{name}（{counts}）")
    return changed


def _entry(record: dict, role: str, namespace: str = ""):
    """取某个角色的成功记录；发布按命名空间分别记，不能把整张表当成一条记录。"""
    value = record.get(role)
    if not isinstance(value, dict):
        return None
    if role == "publish":
        value = value.get(namespace)
    return value if isinstance(value, dict) else None


def decide(args) -> int:
    record = read_stamp()
    current = _role_inputs(args.role)
    if record is None:
        print(f"[stamp] 需要执行「{args.role}」：{stamp_path()} 不存在，按过期处理")
        return 1
    entry = _entry(record, args.role, args.namespace)
    if entry is None:
        where = f"（{args.namespace}）" if args.namespace else ""
        print(f"[stamp] 需要执行「{args.role}」{where}：记录里没有这一环的成功时间")
        return 1
    if entry.get("fp") != current["fp"]:
        changed = _changed_roots(record, current)
        detail = "、".join(changed[:4]) if changed else "输入集合或指纹算法变化"
        print(f"[stamp] 需要执行「{args.role}」：源码自 {_stamp_time(entry.get('at'))} 起已变化（{detail}）")
        return 1
    if args.role == "publish" and entry.get("generation") != _compiler_generation():
        print("[stamp] 需要发布：编译器 generation 已变化")
        return 1
    if entry.get("args") != args.args:
        print(f"[stamp] 需要执行「{args.role}」：本次参数与上次不同（{args.args or '（空）'}）")
        return 1
    if args.role == "build":
        pending = missing_artifacts(args.args)
        if pending:
            print(f"[stamp] 需要执行「{args.role}」：产物不齐备（{'、'.join(pending[:4])}）")
            return 1
    where = f"（{args.namespace}）" if args.namespace else ""
    print(
        f"[stamp] 跳过「{args.role}」{where}：源码与参数和 {_stamp_time(entry.get('at'))} 那次成功执行"
        f"完全一致，产物齐备（FORCE=1 可强制重做）"
    )
    return 0


def begin(args) -> int:
    if args.dry_run:
        # 预览不写记录：把一次没发生过的执行记成成功，会让下一次真跑被跳过。
        print(f"[stamp] 预览运行：不记录 {args.role} 的开始")
        return 0
    record = read_stamp() or {"v": VERSION}
    if args.role == "build" and getattr(args, "snapshot", False):
        # The compiler owns input acquisition and the successful snapshot
        # receipt. A second live-tree survey adds no proof and can race it.
        record["started"] = _now()
        record["inputMode"] = "snapshot"
        record.setdefault("roots", {})
        record.pop("build", None)
        write_stamp(record)
        print("[stamp] 记录构建开始；输入身份由本次编译快照提供")
        return 0
    current = _role_inputs(args.role)
    record.update({"v": VERSION, "fp": current["fp"], "roots": current["roots"]})
    record["collections"] = current["collections"]
    record["started"] = _now()
    # 先落盘再干活：中途被打断时文件停在这一格，下次读到就知道上一轮没跑完。
    if args.role != "publish":
        record.pop(args.role, None)
    if args.role == "publish":
        record.setdefault("publish", {})
        if isinstance(record["publish"], dict):
            old = record["publish"].pop(args.namespace, None)
            if old and "objectsByTarget" in old:
                # Transfer proofs survive a new attempt; fp/at/generation do
                # not. Only commit can mark the whole publication successful.
                record["publish"][args.namespace] = {"objectsByTarget": old["objectsByTarget"]}
    write_stamp(record)
    print(f"[stamp] 记录开始：{args.role}（源码指纹 {current['fp'][:12]}，输入 {_total(current)} 个文件）")
    return 0


def _total(current: dict) -> int:
    return sum(info["n"] for info in current["roots"].values())


def commit(args) -> int:
    if args.dry_run:
        print(f"[stamp] 预览运行：不记录 {args.role} 的成功（远端与本地都没有真的变过）")
        return 0
    record = read_stamp() or {"v": VERSION}
    if args.role == "build":
        # The command compiled copied bytes, not a late survey of live inputs.
        # Bind success to that exact receipt/generation. Source edits now belong
        # to the next command; do not falsely stamp their current fingerprint.
        try:
            receipt = json.loads((_dist_root() / ".command-build.json").read_text(encoding="utf-8"))
            requested = datetime.datetime.fromisoformat(
                receipt["requestedAt"].replace("Z", "+00:00")
            ).timestamp()
            valid = (
                receipt.get("abi") == "command-build/1"
                and receipt.get("origin") == str(project_root().resolve())
                and receipt.get("output") == str(_dist_root().resolve())
                and receipt.get("compilerExit") == 0
                and isinstance(receipt.get("generation"), str)
                and bool(receipt["generation"])
                and receipt.get("generation") == _compiler_generation()
                and isinstance(record.get("started"), (int, float))
                and requested >= record["started"]
            )
        except (OSError, ValueError, KeyError, TypeError):
            valid = False
        if valid:
            started = record.pop("started", None)
            record[args.role] = {
                "fp": "snapshot:" + receipt["snapshot"],
                "snapshot": receipt["snapshot"],
                "generation": receipt["generation"],
                "at": _now(),
                "args": args.args,
                "receipt": ".command-build.json",
            }
            write_stamp(record)
            print(
                f"[stamp] 记录快照构建成功：{receipt['snapshot'][:12]}（用时 {_elapsed(started)}s；后续源码变化归下次命令）"
            )
            return 0
        if record.get("inputMode") == "snapshot":
            print("[stamp] 本次构建没有匹配的成功快照回执，不记为成功", file=sys.stderr)
            return 2
    current = _role_inputs(args.role)
    started = record.get("started")
    if record.get("fp") not in (None, current["fp"]):
        print(
            f"[stamp] 本轮执行期间源码发生了变化（记录 {str(record.get('fp'))[:12]} → "
            f"现在 {current['fp'][:12]}），不记为成功；请重跑",
            file=sys.stderr,
        )
        return 2
    record.update({"v": VERSION, "fp": current["fp"], "roots": current["roots"]})
    record["collections"] = current["collections"]
    record.pop("started", None)
    entry = {"fp": current["fp"], "at": _now(), "args": args.args}
    if args.role == "publish":
        entry["namespace"] = args.namespace
        published = record.get("publish")
        if not isinstance(published, dict):
            published = {}
        entry["generation"] = _compiler_generation()
        if "objectsByTarget" in published.get(args.namespace, {}):
            entry["objectsByTarget"] = published[args.namespace]["objectsByTarget"]
        published[args.namespace] = entry
        record["publish"] = published
        print(f"[stamp] 记录发布成功：{args.namespace or '正式'}（用时 {_elapsed(started)}s）")
    else:
        record[args.role] = entry
        print(f"[stamp] 记录成功：{args.role}（用时 {_elapsed(started)}s，输入 {_total(current)} 个文件）")
    write_stamp(record)
    return 0


def _elapsed(started) -> str:
    if not isinstance(started, (int, float)):
        return "?"
    return f"{_now() - started:.1f}"


def _stale_note(entry: dict, current: dict) -> str:
    """这一条记录相对当前源码还成立吗——show 的价值就在这一格，不必再跑一次 decide。"""
    return "" if entry.get("fp") == current["fp"] else "  ← 源码已变化，需重做"


def show(args) -> int:
    record = read_stamp()
    if record is None:
        print(f"{stamp_path()} 不存在：没有可用的构建记录，下一次 make 会重新生成一切。")
        return 0
    current = survey()
    print(f"记录文件：{stamp_path()}")
    print(f"源码指纹：{record.get('fp')}（{_total(record)} 个输入文件）")
    if record.get("fp") == current["fp"]:
        print(f"当前源码：与记录一致（{_total(current)} 个输入文件），各环可按记录跳过")
    else:
        changed = _changed_roots(record, current)
        detail = "、".join(changed[:4]) if changed else "输入集合或指纹算法变化"
        print(f"⚠ 当前源码已变化：{detail}")
    print(f"最近检查：{_stamp_time(record.get('checked'))}")
    if record.get("started"):
        print(f"⚠ 上一轮 {_stamp_time(record['started'])} 开始的执行没有收尾，按过期处理")
    for role, label in (("build", "构建"), ("verify", "产物校验")):
        entry = _entry(record, role)
        if entry:
            print(
                f"{label}：{_stamp_time(entry.get('at'))}（参数 {entry.get('args') or '（空）'}）"
                f"{_stale_note(entry, current)}"
            )
    published = record.get("publish")
    if isinstance(published, dict):
        for namespace in sorted(published):
            entry = published[namespace] or {}
            print(
                f"发布 {namespace or '正式'}：{_stamp_time(entry.get('at'))}"
                f"（参数 {entry.get('args') or '（空）'}）{_stale_note(entry, current)}"
            )
    collections = record.get("collections")
    if isinstance(collections, dict) and collections:
        print("集合输入：")
        for name in sorted(collections):
            info = collections[name]
            now = current["collections"].get(name) or {}
            mark = "" if now.get("d") == info.get("d") else "  ← 已变化"
            print(f"  {name:20s} {info.get('n', 0):6d} 个文件  指纹 {str(info.get('d'))[:12]}{mark}")
    return 0


def main(argv=None) -> int:
    global _DOCUMENT_OUTPUT
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    for name in ("decide", "begin", "commit"):
        sub = subparsers.add_parser(name)
        sub.add_argument("--role", required=True, choices=("build", "verify", "publish"))
        sub.add_argument("--args", default="", help="这一步的命令行参数（不含 --dry-run）")
        sub.add_argument("--namespace", default="", help="发布命名空间：空为正式，pre/ 为预发布")
        sub.add_argument("--document-output", help="已验收 PRE 文档批次的独立产物目录")
        if name == "begin":
            sub.add_argument(
                "--snapshot", action="store_true", help="由编译器提供本次输入快照，不重复遍历源码"
            )
        if name in ("begin", "commit"):
            sub.add_argument("--dry-run", action="store_true", help="预览运行：不写入任何记录")
    subparsers.add_parser("show")
    args = parser.parse_args(argv)
    if hasattr(args, "args"):
        # 去掉首尾空白：Makefile 里的空变量会留下一串空格，记录里看着像有内容。
        args.args = args.args.strip()
    previous = _DOCUMENT_OUTPUT
    if getattr(args, "document_output", None) is not None:
        name = args.document_output
        if (
            args.role != "publish"
            or args.namespace != "pre/"
            or not name
            or "\\" in name
            or any(part in ("", ".", "..") for part in name.removeprefix("/").split("/"))
            or not any(
                token.startswith("semantic-upload-plan=")
                and len(token.split("=", 1)[1]) == 64
                and all(c in "0123456789abcdef" for c in token.split("=", 1)[1])
                for token in args.args.split()
            )
        ):
            raise ValueError("document stamp requires an exact accepted PRE upload plan and isolated output")
        output = project_root() / name
        if (
            output.resolve() != output
            or output == project_root()
            or output in project_root().parents
            or output == project_root() / load_config()["site"]["distRoot"]
        ):
            raise ValueError("document stamp cannot address primary or redirected output")
        _DOCUMENT_OUTPUT = output
    try:
        if args.command == "decide":
            return decide(args)
        if args.command == "begin":
            return begin(args)
        return commit(args) if args.command == "commit" else show(args)
    finally:
        _DOCUMENT_OUTPUT = previous


if __name__ == "__main__":
    sys.exit(main())
