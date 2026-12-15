#!/usr/bin/env python3
"""srcs/ops/count_lines.py —— 代码行数统计与源码树展示。

范围由本脚本确定，cloc 负责逐文件分类空行、注释和代码。

用法（从仓库根目录运行）：

  python3 srcs/ops/count_lines.py count [test] [skills] [-<路径>...]
  python3 srcs/ops/count_lines.py tree  [test] [skills] [-<路径>...]

裸词：
  test       计入测试文件（默认剔除）
  skills     计入 .agents/skills/airi（默认剔除）
  -<路径>    额外剔除一条仓库相对路径

`-<路径>` 是脚本的排除参数；例如 `python3 srcs/ops/count_lines.py count -srcs/plugins`。
交互式 shell 中避免使用 `!` 表示排除路径，防止触发历史展开。

默认范围由 project.yaml 的 counts 节声明，读取时由共享配置加载器校验。
"""

import csv
import io
import os
import re
import subprocess
import sys
import unicodedata
from pathlib import Path

from task_progress import Task

import config

# 这些扩展名在本仓库里装的是数据与清单（package.json、package-lock、collection.yaml、
# yaml 配置、文档正文），不是代码，计进去只会让"代码行数"失真。
NON_CODE_EXTENSIONS = {"md", "json", "lock", "yaml", "yml", "txt", "bundle"}

DOC_EXTENSIONS = {"md"}

TEST_DIR_NAMES = {"test", "tests", "__tests__"}
TEST_SEGMENTS = {"test", "tests", "spec"}

SKILLS_ROOT = ".agents/skills/airi"

NAME_WIDTH = 38


def repo_root():
    # A registered projection owns the effective count settings, but has no
    # Git index. Inspect the tracked framework, including optional skills.
    return Path(os.environ.get("AIRI_DOCS_CALLER_ROOT") or config.project_root())


def under(path, prefix):
    """路径是否等于 prefix 或位于其下。按段判断，避免 srcs/scriptsX 命中 srcs/scripts。"""
    if not prefix:
        return True
    return path == prefix or path.startswith(prefix + "/")


def parent_of(rel):
    """父目录路径；顶层文件与顶层目录的父目录是根，记作空串。"""
    return rel.rsplit("/", 1)[0] if "/" in rel else ""


def extension_of(rel):
    name = rel.rsplit("/", 1)[-1]
    return name.rsplit(".", 1)[-1].lower() if "." in name else ""


def is_test_file(rel):
    """绑判据不绑名单。

    文件名去掉扩展名后按 `-` `_` `.` 切段，任一段是 test/tests/spec 即成立；或位于名为
    test/tests/__tests__ 的目录下。一条规则同时覆盖 x.test.mjs、x_test.py、test_x.py、
    x-test.mjs、test-suite.mjs、test/ 下的 *.test.js——不必逐个枚举，本仓库反复出现的
    白名单式缺陷正是要避免的。
    """
    parts = rel.split("/")
    if any(part in TEST_DIR_NAMES for part in parts[:-1]):
        return True
    stem = re.sub(r"\.[A-Za-z0-9]+$", "", parts[-1])
    return any(segment in TEST_SEGMENTS for segment in re.split(r"[-_.]", stem))


def git_tracked_files(root):
    """只认已跟踪且工作区仍在的文件：构建产物与 node_modules 天然不在内，无需另立排除规则。

    索引会把"已删除但尚未 add"的路径继续算作已跟踪，而 cloc 读的是磁盘，这类路径
    根本取不到内容。不在此处过滤，show-files 就会展示一个磁盘上并不存在的目录，
    与 count-line 对不上。
    """
    proc = subprocess.run(["git", "-C", str(root), "ls-files", "-z"], capture_output=True, check=False)
    if proc.returncode != 0:
        print("错误：git ls-files 失败，请确认在仓库内运行", file=sys.stderr)
        sys.exit(2)
    return [name for name in proc.stdout.decode("utf-8").split("\0") if name and (root / name).is_file()]


def run_cloc(root, files):
    """返回 (cloc 版本, {相对路径: (语言, 空行, 注释, 代码)})。

    逐文件结果里出现的文件，就是 cloc 认得的代码文件；本脚本再按范围与测试规则筛。
    """
    progress = Task(
        "统计代码行",
        action="运行 cloc 统计代码行",
        object=str(root),
        capability="opaque",
        reason="cloc 只在结束时返回逐文件统计",
    )
    try:
        proc = subprocess.run(
            ["cloc", "--list-file=-", "--by-file", "--csv", "--quiet"],
            cwd=str(root),
            input="".join(name + "\n" for name in files),
            capture_output=True,
            text=True,
            check=False,
        )
    except FileNotFoundError:
        print(
            "错误：需要 cloc，装法：brew install cloc（macOS）/ apt-get install cloc（Debian）",
            file=sys.stderr,
        )
        sys.exit(2)
    progress.end("success" if proc.returncode == 0 else "failed")
    if proc.returncode != 0:
        print("错误：cloc 执行失败：%s" % proc.stderr.strip(), file=sys.stderr)
        sys.exit(2)

    version = None
    records = {}
    for row in csv.reader(io.StringIO(proc.stdout)):
        if not row:
            continue
        if row[0] == "language":
            # cloc 把版本横幅塞在表头最后一列，是唯一能拿到版本的地方。
            matched = re.search(r"cloc v\s*([\d.]+)", row[-1])
            if matched:
                version = matched.group(1)
            continue
        if row[0] == "SUM" or len(row) < 5:
            continue
        filename = row[1]
        rel = filename[2:] if filename.startswith("./") else filename
        records[rel] = (row[0], int(row[2]), int(row[3]), int(row[4]))
    return version, records


def parse_words(words):
    """裸词 → 口径开关。未知词直接报错，不静默忽略（否则拼错一个词就悄悄换口径）。"""
    include_tests = False
    include_skills = False
    extra_excludes = []
    for word in words:
        if word == "test":
            include_tests = True
        elif word == "skills":
            include_skills = True
        elif word.startswith("-") and len(word) > 1:
            extra_excludes.append(word[1:].strip("/"))
        else:
            print(
                "错误：无法识别的参数 %r；可用：test / skills / -<路径>" % word,
                file=sys.stderr,
            )
            sys.exit(2)
    return include_tests, include_skills, extra_excludes


class Scope:
    """范围判定：根、排除项、文档树，全部来自 project.yaml。"""

    def __init__(self, cfg, include_skills, extra_excludes):
        counts = cfg["counts"]
        self.roots = list(counts["roots"])
        self.excluded = list(counts["excluded"])
        if include_skills:
            # skills 开启时它从排除项升格成根；关着的时候必须留在排除项里，否则它既不是根
            # 也不是排除项，两头不沾——连"为什么不计入"都答不上来。
            self.roots.append(SKILLS_ROOT)
            self.excluded = [p for p in self.excluded if p != SKILLS_ROOT]
        self.excluded += extra_excludes
        self.docs_root = cfg["site"]["srcRoot"]
        self.extra_excludes = extra_excludes

    def in_scope(self, rel):
        if under(rel, self.docs_root):
            return False
        if any(under(rel, prefix) for prefix in self.excluded):
            return False
        # 仓库根部的文件（Makefile、ruff.toml、.editorconfig）是项目自身代码，不属于任何
        # 一棵根树，但漏掉它们等于静默少算——单列一条判据，而不是往 roots 里塞文件名。
        if "/" not in rel:
            return True
        return any(under(rel, prefix) for prefix in self.roots)

    def owner(self, rel):
        """这个文件被哪条规则挡在外面，用于树里给折叠目录一句解释。"""
        if under(rel, self.docs_root):
            return "文档正文"
        if any(under(rel, prefix) for prefix in self.excluded):
            return "已排除"
        return "不在统计范围"


def visible(rel, scope, include_tests):
    return scope.in_scope(rel) and (include_tests or not is_test_file(rel))


def countable(rel, scope, include_tests, records):
    """进统计的文件：在范围内、口径允许、且 cloc 认得它是代码。"""
    return visible(rel, scope, include_tests) and is_code(rel) and rel in records


def is_code(rel):
    """唯一的"算不算代码"判据：计数与树标签共用它，免得两处各定一套。"""
    return extension_of(rel) not in NON_CODE_EXTENSIONS


def classify(rel):
    if is_test_file(rel):
        return "test"
    if not is_code(rel):
        return "doc" if extension_of(rel) in DOC_EXTENSIONS else "data"
    return "src"


def _width(text):
    """中文按两列算，否则表头与数字列永远对不齐。"""
    return sum(2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1 for ch in text)


def _pad(text, width, right=False):
    gap = " " * max(0, width - _width(text))
    return gap + text if right else text + gap


def _comma(value):
    return "{:,}".format(value)


def render_count(scope, include_tests, files, records, version):
    counted = [rel for rel in files if countable(rel, scope, include_tests, records)]

    languages = {}
    for rel in counted:
        language, blank, comment, code = records[rel]
        row = languages.setdefault(language, [0, 0, 0, 0])
        row[0] += 1
        row[1] += blank
        row[2] += comment
        row[3] += code

    rows = sorted(languages.items(), key=lambda item: (-item[1][3], item[0]))
    headers = ("语言", "文件", "空行", "注释", "代码")
    widths = [max(_width(headers[0]), _width("合计"))]
    widths += [6, 8, 8, 10]
    for language, _ in rows:
        widths[0] = max(widths[0], _width(language))
    total_width = sum(widths) + 2 * (len(widths) - 1)

    def line(cells):
        out = [_pad(cells[0], widths[0])]
        for index, cell in enumerate(cells[1:], start=1):
            out.append(_pad(cell, widths[index], right=True))
        return "  ".join(out).rstrip()

    print(line(list(headers)))
    for language, (count, blank, comment, code) in rows:
        print(line([language, _comma(count), _comma(blank), _comma(comment), _comma(code)]))
    print("─" * total_width)
    totals = [sum(values[index] for _, values in rows) for index in range(4)]
    print(line(["合计"] + [_comma(value) for value in totals]))

    if not rows:
        print("（当前口径下没有可统计的文件）", file=sys.stderr)

    # 只列"说了就能改"的口径：每条提示对应的裸词必须真能把它算回来。licenses 这类
    # 本来就在根之外的排除项不提——它们的排除是冗余的，`-- -attic` 也救不回来。
    notes = []
    if not include_tests:
        tests = [
            rel
            for rel in files
            if scope.in_scope(rel) and is_test_file(rel) and is_code(rel) and rel in records
        ]
        notes.append(
            (
                "测试",
                len(tests),
                sum(records[rel][3] for rel in tests),
                "python3 srcs/ops/count_lines.py count test 计入",
            )
        )
    for prefix in scope.excluded:
        if prefix in scope.extra_excludes:
            continue
        owned = [
            rel
            for rel in files
            if under(rel, prefix)
            and is_code(rel)
            and rel in records
            and (prefix == SKILLS_ROOT or any(under(rel, r) for r in scope.roots))
        ]
        if not owned:
            continue
        hint = (
            "python3 srcs/ops/count_lines.py count skills 计入"
            if prefix == SKILLS_ROOT
            else "python3 srcs/ops/count_lines.py count -%s 改口径" % prefix
        )
        notes.append((prefix, len(owned), sum(records[rel][3] for rel in owned), hint))
    for index, (label, count, lines, hint) in enumerate(notes):
        head = "已排除：" if index == 0 else "        "
        print("%s%s %d 文件 / %s 行（%s）" % (head, label, count, _comma(lines), hint))
    print("cloc %s" % (version or "版本未知"))


def reason_of(rel, scope):
    """折叠目录那一行要给个解释：不在范围的说被哪条规则挡下，在范围却没计入的说为什么。"""
    if not scope.in_scope(rel):
        return scope.owner(rel)
    return {"test": "测试", "doc": "文档正文", "data": "数据", "src": "源码"}[classify(rel)]


def render_tree(scope, include_tests, files, records):
    shown = {rel for rel in files if visible(rel, scope, include_tests)}
    counted = {rel for rel in shown if countable(rel, scope, include_tests, records)}

    # 每个目录下有哪些文件，一次遍历收齐。
    dirs = {}
    for rel in files:
        parts = rel.split("/")
        for index in range(1, len(parts)):
            dirs.setdefault("/".join(parts[:index]), []).append(rel)

    def code_sum(prefix):
        return sum(records[rel][3] for rel in counted if under(rel, prefix))

    # 展开判据是"子树里有计入的文件"，不是"有可见文件"——否则 scripts/baselines 这类
    # 只装 JSON 的目录会整棵展开，用不统计的内容淹没输出。
    expand = set()
    for rel in counted:
        parts = rel.split("/")
        for index in range(1, len(parts)):
            expand.add("/".join(parts[:index]))

    def prefix_line(depth_prefix, branch, name, tail):
        return (depth_prefix + branch + _pad(name, NAME_WIDTH) + tail).rstrip()

    def walk(prefix, depth_prefix, out):
        entries = [(path, True) for path in dirs if parent_of(path) == prefix]
        entries += [(rel, False) for rel in files if parent_of(rel) == prefix]
        entries.sort(key=lambda item: (not item[1], item[0]))

        for index, (path, is_dir) in enumerate(entries):
            last = index == len(entries) - 1
            branch = "└── " if last else "├── "
            name = path.rsplit("/", 1)[-1]
            if is_dir:
                if path in expand:
                    code = code_sum(path)
                    tail = _comma(code) if code else ""
                    out.append(prefix_line(depth_prefix, branch, name + "/", tail))
                    walk(path, depth_prefix + ("    " if last else "│   "), out)
                else:
                    reasons = sorted({reason_of(rel, scope) for rel in dirs[path]})
                    label = "%d 文件，%s" % (len(dirs[path]), "/".join(reasons))
                    out.append(prefix_line(depth_prefix, branch, name + "/", "[%s]" % label))
            elif path in shown:
                if path in counted:
                    tail = "%s  [%s]" % (_comma(records[path][3]), classify(path))
                elif is_code(path):
                    tail = "[未计入]"  # cloc 不认识这个扩展名（.tpl、.gitignore 之类）
                else:
                    tail = "[%s]" % classify(path)
                out.append(prefix_line(depth_prefix, branch, name, tail))

    out = ["%s/   %s" % (repo_root().name, _comma(code_sum("")))]
    walk("", "", out)
    for line in out:
        print(line)


def main(argv):
    if not argv or argv[0] not in ("count", "tree"):
        print(__doc__, file=sys.stderr)
        return 2
    mode = argv[0]
    include_tests, include_skills, extra_excludes = parse_words(argv[1:])

    cfg = config.load_count_settings()
    root = repo_root()
    scope = Scope(cfg, include_skills, extra_excludes)
    files = git_tracked_files(root)
    version, records = run_cloc(root, files)

    if mode == "count":
        render_count(scope, include_tests, files, records, version)
    else:
        render_tree(scope, include_tests, files, records)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
