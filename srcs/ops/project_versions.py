#!/usr/bin/env python3
"""Compare exact document baselines with observed upstream tips; never checkout sources."""

from __future__ import annotations

import argparse
import concurrent.futures
import datetime
import fcntl
import hashlib
import json
import os
import re
import signal
import subprocess
import sys
import time
import unicodedata
from contextlib import contextmanager
from pathlib import Path

from task_progress import Task, diagnostic, ensure_progress

from config import build_cache_dir, load_collections

ROOT = Path(__file__).resolve().parents[2]
SHA = re.compile(r"[0-9a-f]{40,64}\Z")


def git(repository, *args, timeout=30, check=True):
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0"}
    env.setdefault("GIT_SSH_COMMAND", "ssh -oBatchMode=yes -oConnectTimeout=10")
    argv = ["git", "-c", "color.ui=false", "-c", "core.quotepath=false"]
    if repository:
        argv += ["-C", str(repository)]
    process = subprocess.Popen(
        argv + list(args),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
        start_new_session=True,
    )
    try:
        stdout, stderr = process.communicate(timeout=timeout)
    except subprocess.TimeoutExpired as error:
        os.killpg(process.pid, signal.SIGKILL)
        process.communicate()
        raise RuntimeError(f"Git 请求超时（{timeout}s）") from error
    if check and process.returncode:
        raise RuntimeError(stderr.strip() or f"git {args[0]}: exit {process.returncode}")
    return stdout.strip(), process.returncode


def bindings(collections, *, selected=None, projects=None, include_all=False, dependencies=False):
    """Use collection source revisions, not the clone checkout or commits inventory."""
    known = {record["id"] for record in collections}
    if selected and set(selected) - known:
        raise ValueError("未知集合: " + ", ".join(sorted(set(selected) - known)))
    rows = {}
    for record in collections:
        collection, config = record["id"], record["config"]
        if selected:
            if collection not in selected:
                continue
        elif not include_all and (
            not config.get("publish", False) or config.get("search", {}).get("includeInSite") is False
        ):
            continue
        sources = {source["path"]: source for source in config.get("projectSources", [])}

        def add(source, revision, entries, role, collection=collection):
            key = (collection, source["path"], revision, source.get("kind", "git"))
            row = rows.setdefault(
                key,
                {
                    "collection": collection,
                    "project": source["path"],
                    "kind": source.get("kind", "git"),
                    "baseline": revision,
                    "url": source.get("url"),
                    "configuredBranch": source.get("branch"),
                    "documents": [],
                    "role": role,
                },
            )
            row["documents"] = sorted(set(row["documents"]) | set(entries))

        repositories = config.get("repositories", [])
        for repository in repositories:
            source = sources.get(repository["path"])
            if not source:
                raise ValueError(f"{collection}: 未声明来源 {repository['path']}")
            entries = [
                item["entry"]
                for item in config.get("revisions", [])
                if repository["id"] in item.get("repositories", [])
            ]
            if entries:
                add(source, repository["commit"], entries, "history")
        if not repositories and config.get("revisions"):
            source_name = Path(config.get("sourceRoot", "")).name
            source = sources.get(source_name)
            if not source:
                raise ValueError(f"{collection}: 无法确定单仓库历史来源")
            for revision in config["revisions"]:
                add(source, revision["commit"], [revision["entry"]], "history")
        used = {row["project"] for row in rows.values() if row["collection"] == collection}
        for source in sources.values():
            if source["path"] not in used:
                add(source, source.get("revision") or source.get("checkout"), [], "declaration")
            if dependencies:

                def visit(items):
                    for item in items:
                        add(item, item.get("revision"), [], "index-dependency")
                        visit(item.get("dependencies", []))

                visit(source.get("dependencies", []))
    if projects:
        available = {row["project"] for row in rows.values()}
        if set(projects) - available:
            raise ValueError("当前范围没有项目: " + ", ".join(sorted(set(projects) - available)))
    return [
        row
        for _, row in sorted(rows.items(), key=lambda pair: tuple(str(x) for x in pair[0]))
        if not projects or row["project"] in projects
    ]


def cache_identity(url, branch=None):
    return hashlib.sha256(json.dumps([url, branch], ensure_ascii=False).encode()).hexdigest()


@contextmanager
def repository_lock(file, timeout):
    with file.open("a") as lock:
        start = time.monotonic()
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() - start >= timeout:
                    raise RuntimeError("版本报告缓存正被其他进程更新") from None
                time.sleep(0.05)
        try:
            yield
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


def observe(root, url, branch, source_paths, cache_root, *, offline=False, timeout=30):
    """Private bare cache borrows existing objects; no refs/config/index in PROJECTS change."""
    directory = cache_root / cache_identity(url, branch)
    receipt_path = directory / "observation.json"
    if offline:
        if not receipt_path.is_file():
            raise RuntimeError("无离线版本记录；请先联网运行一次")
        receipt = json.loads(receipt_path.read_text())
        if receipt.get("url") != url or receipt.get("requestedBranch") != branch:
            raise RuntimeError("离线版本记录身份不匹配")
        if not SHA.fullmatch(receipt.get("latest", "")):
            raise RuntimeError("离线版本记录 hash 无效")
        return {**receipt, "freshness": "cached"}, directory / "repository.git"
    directory.mkdir(parents=True, exist_ok=True)
    with repository_lock(directory / "writer.lock", timeout):
        repository = directory / "repository.git"
        if not repository.exists():
            git(None, "init", "--bare", str(repository), timeout=timeout)
        objects = []
        for source in sorted(set(source_paths)):
            source_dir = root / "PROJECTS" / source
            if (source_dir / ".git").exists():
                shallow, _ = git(source_dir, "rev-parse", "--is-shallow-repository", timeout=timeout)
                if shallow == "true":
                    continue  # A shallow alternate's missing parents cannot prove commit counts.
                object_path, _ = git(source_dir, "rev-parse", "--git-path", "objects", timeout=timeout)
                physical = (source_dir / object_path).resolve()
                if "\n" not in str(physical) and physical.is_dir():
                    objects.append(str(physical))
        (repository / "objects/info/alternates").write_text("\n".join(objects) + "\n")
        if branch:
            git(None, "check-ref-format", "refs/heads/" + branch)
        ref = "refs/heads/" + branch if branch else "HEAD"
        advertised, _ = git(None, "ls-remote", "--symref", "--exit-code", "--", url, ref, timeout=timeout)
        latest = None
        resolved_ref = ref
        for line in advertised.splitlines():
            value, _, name = line.partition("\t")
            if name != ref:
                continue
            if value.startswith("ref: "):
                resolved_ref = value[5:]
            elif SHA.fullmatch(value):
                latest = value
        if not latest:
            raise RuntimeError("远端未返回请求分支的提交")
        _, missing = git(repository, "rev-list", "--count", latest, check=False, timeout=timeout)
        if missing:
            # With no local have-ref, fetch a complete history even after an interrupted fetch.
            git(repository, "update-ref", "-d", "refs/heads/report-latest")
            git(
                repository,
                "fetch",
                "--no-tags",
                "--no-write-fetch-head",
                "--",
                url,
                resolved_ref,
                timeout=timeout,
            )
        _, missing = git(repository, "rev-list", "--count", latest, check=False, timeout=timeout)
        if missing:
            raise RuntimeError("无法验证完整远端历史（查询期间可能发生变化），请重试")
        git(repository, "update-ref", "refs/heads/report-latest", latest)
        receipt = {
            "url": url,
            "requestedBranch": branch,
            "upstreamRef": resolved_ref,
            "latest": latest,
            "observedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
            "freshness": "remote",
        }
        temporary = receipt_path.with_suffix(".tmp")
        temporary.write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
        temporary.replace(receipt_path)
        return receipt, repository


def line_stats(repository, baseline, latest, timeout):
    data, _ = git(
        repository, "diff", "--find-renames", "--numstat", "-z", baseline, latest, "--", timeout=timeout
    )
    fields = data.split("\0") if data else []
    result = {"files": 0, "added": 0, "deleted": 0, "binary": 0}
    index = 0
    while index < len(fields):
        part = fields[index]
        index += 1
        if not part:
            continue
        added, deleted, file = part.split("\t", 2)
        if not file:  # -z renames use two following path records.
            index += 2
        result["files"] += 1
        if added == "-" or deleted == "-":
            result["binary"] += 1
        else:
            result["added"] += int(added)
            result["deleted"] += int(deleted)
    return result


def compare(row, observation, repository, *, summary=False, tree=False, stats=False, limit=20, timeout=30):
    answer = {**row, **observation, "behind": None, "ahead": None, "status": "ok"}
    baseline, latest = row["baseline"], observation["latest"]
    if not baseline or not SHA.fullmatch(baseline):
        raise ValueError("文档未声明完整历史提交")
    git(repository, "cat-file", "-e", baseline + "^{commit}", timeout=timeout)
    counts, _ = git(
        repository, "rev-list", "--left-right", "--count", baseline + "..." + latest, "--", timeout=timeout
    )
    ahead, behind = map(int, counts.split())
    answer.update(ahead=ahead, behind=behind)
    if not ahead:
        answer["relationship"] = "equal" if not behind else "behind"
    elif not behind:
        answer["relationship"] = "ahead"
    else:
        _, unrelated = git(repository, "merge-base", baseline, latest, check=False, timeout=timeout)
        if unrelated not in (0, 1):
            git(repository, "merge-base", baseline, latest, timeout=timeout)
        answer["relationship"] = "unrelated" if unrelated else "diverged"
    if summary or tree:
        answer["baselineSubject"], _ = git(repository, "show", "-s", "--format=%s", baseline, timeout=timeout)
        answer["latestSubject"], _ = git(repository, "show", "-s", "--format=%s", latest, timeout=timeout)
    if stats:
        answer["stats"] = line_stats(repository, baseline, latest, timeout)
    if tree:
        answer["graph"], _ = git(
            repository,
            "log",
            "--graph",
            "--left-right",
            "--boundary",
            "--no-decorate",
            f"--max-count={limit}",
            "--format=%h %s",
            baseline + "..." + latest,
            "--",
            timeout=timeout,
        )
        answer["graphLimit"] = limit
        answer["graphCommitsTotal"] = ahead + behind
    return answer


def report(
    root,
    rows,
    *,
    offline=False,
    branch=None,
    summary=False,
    tree=False,
    stats=False,
    limit=20,
    timeout=30,
    jobs=4,
    cache_root=None,
):
    groups = {}
    for row in rows:
        if row["kind"] == "git":
            groups.setdefault(row["url"], []).append(row["project"])
    if groups and cache_root is None:
        cache_root = build_cache_dir(root, "project-versions")
    observations = {}

    def query(item):
        url, paths = item
        try:
            return url, observe(root, url, branch, paths, cache_root, offline=offline, timeout=timeout)
        except (RuntimeError, OSError, ValueError) as error:
            return url, {"error": str(error)}

    with Task("观测项目上游", total=len(groups), unit="仓库") as progress:
        with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as pool:
            futures = [pool.submit(query, item) for item in groups.items()]
            for future in concurrent.futures.as_completed(futures):
                url, observation = future.result()
                observations[url] = observation
                progress.update(completed=len(observations))
                if isinstance(observation, dict):
                    diagnostic(observation["error"], level="warning", code="UPSTREAM_QUERY", location=url)
    result = []
    # Share expensive history walks and details across collections with the same baseline.
    compared = {}
    for row in rows:
        if row["kind"] == "local":
            result.append({**row, "latest": None, "behind": None, "ahead": None, "status": "local"})
            continue
        observation = observations[row["url"]]
        if isinstance(observation, dict):
            result.append(
                {
                    **row,
                    "latest": None,
                    "behind": None,
                    "ahead": None,
                    "status": "error",
                    "error": observation["error"],
                }
            )
            continue
        receipt, repository = observation
        identity = (row["url"], row["baseline"])
        if identity not in compared:
            try:
                compared[identity] = compare(
                    row,
                    receipt,
                    repository,
                    summary=summary,
                    tree=tree,
                    stats=stats,
                    limit=limit,
                    timeout=timeout,
                )
            except (RuntimeError, OSError, ValueError) as error:
                compared[identity] = {
                    **receipt,
                    "behind": None,
                    "ahead": None,
                    "status": "error",
                    "error": str(error),
                }
        result.append({**compared[identity], **row})
    return {"schema": "docs/project-versions/1", "offline": offline, "rows": result}


def clean_text(value, *, escape_pipe=True):
    text = "".join(
        " " if unicodedata.category(ch).startswith("C") and ch not in ("\u200c", "\u200d") else ch
        for ch in str(value)
    )
    return text.replace("|", "\\|") if escape_pipe else text


def width(value):
    return sum(
        0 if unicodedata.combining(ch) else 2 if unicodedata.east_asian_width(ch) in "WF" else 1
        for ch in value
    )


def table(headers, rows):
    values = [[clean_text(value) for value in row] for row in [headers, *rows]]
    sizes = [max(width(row[index]) for row in values) for index in range(len(headers))]
    lines = []
    for index, row in enumerate(values):
        lines.append(
            "| "
            + " | ".join(value + " " * (sizes[column] - width(value)) for column, value in enumerate(row))
            + " |"
        )
        if index == 0:
            lines.append("| " + " | ".join("-" * size for size in sizes) + " |")
    return "\n".join(lines)


def render(data, *, summary=False, tree=False, stats=False, documents=False, full_hash=False):
    headers = ["文档集合 / 项目", "文档 hash", "最新 hash", "落后 / 领先"]
    if summary:
        headers += ["文档提交摘要", "最新提交摘要"]
    if stats:
        headers += ["文件 / +行 / -行 / 二进制"]
    rows = []

    def abbrev(value):
        return (value if full_hash else value[:10]) if value else "—"

    for row in data["rows"]:
        gap = f"{row['behind']} / {row['ahead']}" if row["status"] == "ok" else "—"
        cells = [
            f"{row['collection']} / {row['project']}",
            abbrev(row["baseline"]),
            abbrev(row.get("latest")),
            gap,
        ]
        if summary:
            cells += [row.get("baselineSubject", "—"), row.get("latestSubject", "—")]
        if stats:
            numbers = row.get("stats")
            cells += [
                f"{numbers['files']} / +{numbers['added']} / -{numbers['deleted']} / {numbers['binary']}"
                if numbers
                else "—"
            ]
        rows.append(cells)
    output = [
        table(headers, rows),
        "",
        "落后/领先 = 远端独有/文档独有提交（含合并侧支）；行数为两版本树的净 diff。",
    ]
    if data["offline"]:
        output.append("离线模式：最新 hash 是上次观测值，不代表当前远端最新。")
    if tree:
        output.append("提交图：< 文档独有，> 远端独有，o 边界提交。")
    if not data["rows"]:
        output.append("当前范围没有声明项目来源。")
    for row in data["rows"]:
        label = f"{row['collection']} / {row['project']}"
        if row["status"] == "local":
            output.append(f"- {label}：仓库内本地资源，无独立 Git 提交或远端差距。")
        elif row["status"] == "error":
            output.append(f"- {label}：无法核实；{clean_text(row['error'])}")
        elif row.get("relationship") in ("diverged", "unrelated"):
            output.append(
                f"- {label}：{'历史无共同祖先' if row['relationship'] == 'unrelated' else '历史已分叉'}。"
            )
        if row["role"] != "history" and row["kind"] == "git":
            output.append(f"- {label}：来源声明版本，未声明逐文档历史归属。")
    if tree or documents:
        for row in data["rows"]:
            output += ["", f"### {row['collection']} / {row['project']}"]
            if documents:
                output.extend("- " + name for name in row["documents"])
                if not row["documents"]:
                    output.append("未声明逐文档历史归属。")
            if tree and row.get("graph"):
                output += [
                    clean_text(row.get("upstreamRef", "")),
                    "\n".join(clean_text(line, escape_pipe=False) for line in row["graph"].splitlines()),
                ]
                if row["graphCommitsTotal"] > row["graphLimit"]:
                    output.append(
                        f"最多显示 {row['graphLimit']} 个提交，边界提交另计；差异共 {row['graphCommitsTotal']} 个。"
                    )
    return "\n".join(output)


def positive(value):
    number = int(value)
    if number < 1 or number > 10000:
        raise argparse.ArgumentTypeError("必须为 1..10000")
    return number


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--collection", action="append")
    parser.add_argument("--project", action="append")
    parser.add_argument("--all", action="store_true", help="包括不公开的测试集合")
    parser.add_argument("--dependencies", action="store_true", help="包括索引依赖")
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--branch", help="默认观测远端 HEAD；显式指定所有项目的分支")
    parser.add_argument("--summary", action="store_true")
    parser.add_argument("--tree", action="store_true")
    parser.add_argument("--stats", action="store_true")
    parser.add_argument("--documents", action="store_true")
    parser.add_argument("--full-hash", action="store_true")
    parser.add_argument("--limit", type=positive, default=20)
    parser.add_argument("--timeout", type=positive, default=30)
    parser.add_argument("--jobs", type=positive, default=4)
    parser.add_argument("--format", choices=["table", "json"], default="table")
    parser.add_argument("--strict", action="store_true", help="任一远端或历史查询失败时非零退出")
    args = parser.parse_args(argv)
    try:
        rows = bindings(
            load_collections(args.root, collections=args.collection, metadata=True),
            selected=args.collection,
            projects=args.project,
            include_all=args.all,
            dependencies=args.dependencies,
        )
        data = report(
            args.root,
            rows,
            offline=args.offline,
            branch=args.branch,
            summary=args.summary,
            tree=args.tree,
            stats=args.stats,
            limit=args.limit,
            timeout=args.timeout,
            jobs=args.jobs,
        )
        print(
            json.dumps(data, ensure_ascii=False, indent=2)
            if args.format == "json"
            else render(
                data,
                summary=args.summary or args.tree,
                tree=args.tree,
                stats=args.stats,
                documents=args.documents,
                full_hash=args.full_hash,
            )
        )
        return 1 if args.strict and any(row["status"] == "error" for row in data["rows"]) else 0
    except (RuntimeError, OSError, ValueError) as error:
        print(f"版本报告失败：{error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    ensure_progress("项目版本报告")
    raise SystemExit(main())
