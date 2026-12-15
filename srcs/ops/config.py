#!/usr/bin/env python3
"""srcs/ops/config.py —— project.yaml 的 Python 配置入口。

供 Python 脚本 import（`import config; config.load_config()`），也可作为 CLI 用：

  python3 srcs/ops/config.py --validate           校验结构 + 派生一致性
  python3 srcs/ops/config.py --get <dotted.key>   取单个值（标量原样输出，对象/数组输出 JSON）
  python3 srcs/ops/config.py --get siteBase       派生的 URL 前缀（= "/" + s3.bucket）

派生约定：siteBase 由 s3.bucket 派生（path-style S3，URL 前缀 = bucket 名）；若
配置显式写了 site.base 则优先生效，--validate 会校验其与派生值一致。凭证不在
本文件，AK/SK 从 .s3env（s3.credentials.file，已 gitignore）或环境变量读取。
"""

import json
import shutil
import subprocess
import sys
from functools import lru_cache
from pathlib import Path

_PROJECT_ROOT = Path(__file__).resolve().parents[2]
_CONFIG_PATH = _PROJECT_ROOT / "project.yaml"
_BOOTSTRAP_PATH = _PROJECT_ROOT / "config" / "bootstrap.json"
_NODE_LOADER = _PROJECT_ROOT / "srcs" / "scripts" / "config-loader.mjs"

_cache = None
_settings_cache = None


def project_root():
    return _PROJECT_ROOT


def build_cache_dir(root=None, *parts):
    """构建缓存下的路径：相对根来自 project.yaml 的 site.buildCacheDir。

    缓存刻意留在 srcs/ 之外（prettier/eslint 一类按目录遍历的工具会扫到它），相对路径
    仍以配置为唯一权威，与 srcs/compiler/cache-layout.mjs 同源。传 root 时按该根解析：
    审计脚本与单测都在自建夹具树里复用同一段相对路径。
    """
    global _settings_cache
    if _settings_cache is None:
        process = subprocess.run(
            [node_binary(), str(_NODE_LOADER), "settings"],
            cwd=_PROJECT_ROOT,
            text=True,
            capture_output=True,
        )
        if process.returncode:
            raise RuntimeError(process.stderr.strip() or "project.yaml 设置加载失败")
        _settings_cache = json.loads(process.stdout)
    return Path(root or _PROJECT_ROOT).joinpath(_settings_cache["site"]["buildCacheDir"], *parts)


def node_binary():
    """优先使用 bootstrap.json 指定版本的 Node，兼容原有按主版本安装的便携版。

    其它 Python 脚本要跑 Node 侧加载器时都从这里取解释器，免得同一个版本判据
    抄几遍、各自漂移。
    """
    bootstrap = json.loads(_BOOTSTRAP_PATH.read_text(encoding="utf-8"))
    required = str(bootstrap["nodeVersion"])
    for version in (required, required.split(".", 1)[0]):
        portable = Path.home() / f".local/node-v{version}/bin/node"
        if portable.is_file():
            return str(portable)
    if shutil.which("node"):
        return "node"
    # Non-interactive macOS SSH sessions often omit Homebrew from PATH.
    for candidate in (Path("/opt/homebrew/bin/node"), Path("/usr/local/bin/node")):
        if candidate.is_file():
            return str(candidate)
    return "node"


def load_config():
    """通过 Node 统一加载器读取配置，避免 Python 与 Node 出现两套 YAML 语义。"""
    global _cache
    if _cache is None:
        process = subprocess.run(
            [node_binary(), str(_NODE_LOADER), "project"],
            cwd=_PROJECT_ROOT,
            text=True,
            capture_output=True,
        )
        if process.returncode:
            raise RuntimeError(process.stderr.strip() or "project.yaml 加载失败")
        _cache = json.loads(process.stdout)
    return _cache


def load_collections(root=None, *, include_excluded=False, collections=None, metadata=False):
    """默认返回启用的集合；显式操作可读取被默认排除的集合。"""
    return _load_node_config(
        "collections",
        *(["--all"] if include_excluded else []),
        *(["--metadata"] if metadata else []),
        *_collection_arguments(collections),
        root=root,
    )


def load_count_settings():
    return _load_node_config("counts")


def load_project_sources(
    root, input_root, *, collections=None, included=None, projects=None, dependencies=None
):
    """Read frozen source declarations and the destination's cache layout together."""
    return _load_node_config(
        "project-sources",
        "--storage-root",
        str(root),
        *_collection_arguments(collections),
        *_selector_arguments("--include-collection", included),
        *_selector_arguments("--project", projects),
        *_selector_arguments("--dependency", dependencies),
        root=input_root,
    )


@lru_cache(maxsize=8)
def configured_cache_dir(root):
    """Read this checkout's cache layout when looking for reusable Git objects."""
    return Path(root) / _load_node_config("cache-directory", root=root)


def _collection_arguments(collections):
    return _selector_arguments("--collection", collections)


def _selector_arguments(flag, values):
    return [arg for item in sorted(values or []) for arg in (flag, item)]


def _load_node_config(command, *args, root=None):
    process = subprocess.run(
        [node_binary(), str(_NODE_LOADER), command, *args],
        cwd=root or _PROJECT_ROOT,
        text=True,
        capture_output=True,
    )
    if process.returncode:
        raise RuntimeError(process.stderr.strip() or f"配置加载失败：{command}")
    return json.loads(process.stdout)


def get(dotted):
    """按点路径取配置值；未命中抛 KeyError。"""
    node = load_config()
    for part in dotted.split("."):
        node = node[part]
    return node


def site_base():
    """URL 前缀（含前导 /）。默认派生自 s3.bucket；显式 site.base 覆盖时优先生效。"""
    cfg = load_config()
    explicit = _node(cfg, "site").get("base")
    if explicit:
        return explicit if explicit.startswith("/") else "/" + explicit
    return "/" + cfg["s3"]["bucket"]


def _node(parent, *keys):
    """沿 keys 逐级取子对象；路径上遇到非对象就返回 {}。

    配置是手改的，写坏一层是常态。校验器的职责是把它报出来，而不是抛
    AttributeError —— 那样 Makefile 的解析期守卫只会打一段 traceback。
    """
    for key in keys:
        if not isinstance(parent, dict):
            return {}
        parent = parent.get(key)
    return parent if isinstance(parent, dict) else {}


def validate(cfg=None):
    """Use the Node consumer validator; Python owns no second field schema."""
    try:
        data = load_config() if cfg is None else cfg
        process = subprocess.run(
            [node_binary(), str(_NODE_LOADER), "validate-project"],
            cwd=_PROJECT_ROOT,
            input=json.dumps(data),
            text=True,
            capture_output=True,
        )
        return [] if process.returncode == 0 else [process.stderr.strip() or process.stdout.strip()]
    except (RuntimeError, ValueError) as error:
        return [str(error)]


def _main(argv):
    if not argv:
        print(json.dumps(load_config(), ensure_ascii=False, indent=2))
        return 0
    if "--validate" in argv:
        errors = validate()
        for err in errors:
            print("ERROR: %s" % err, file=sys.stderr)
        return 1 if errors else 0
    if "--get" in argv:
        i = argv.index("--get")
        if i + 1 >= len(argv):
            print("错误: --get 需要一个键（如 s3.bucket / siteBase）", file=sys.stderr)
            return 2
        key = argv[i + 1]
        try:
            value = site_base() if key == "siteBase" else get(key)
        except (KeyError, TypeError):
            print("错误: 未找到配置键: %s" % key, file=sys.stderr)
            return 2
        if isinstance(value, (dict, list)):
            print(json.dumps(value, ensure_ascii=False))
        else:
            print(value)
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(_main(sys.argv[1:]))
