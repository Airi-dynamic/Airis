#!/usr/bin/env python3
"""
将构建产物上传到 S3 兼容的对象存储（站点指定的 bucket）。

S3 部署参数（endpoint/bucket/region、凭证来源、缓存策略）与上传
范围在集中配置 project.yaml 中维护（加载器见 srcs/ops/config.py）；
凭证 AK/SK 不进配置文件，按优先级：
  1. 环境变量：AWS_ACCESS_KEY_ID / S3_AK，AWS_SECRET_ACCESS_KEY / S3_SK
  2. 当前工作树的 .s3env 文件（key=value 格式），缺失时从同一 Git 仓库的主工作树读取

内网 bucket 优先直连。无直连时根据本机与集群到该端点的可达性建立 SSH 中转；
签名使用本机凭证或机器配置指定的发布主机。

Bucket 约定（前缀与源目录动态对应，多级目录递归保留层级）：
  dist/<集合>/* → {bucket}/<集合>/（每个集合自成一个前缀）
  集合 = src/ 下相对路径（可含 `/`），与编译路由同源：docs/team/main → 前缀 team/main。
  PRE=1 或 --pre 仅切换到 pre/；两侧使用同一冻结产物与归属验证。
  正式入口仍是 bucket 根的 index.html，预发布入口为 pre/index.html。

集合上传范围由各 src/<集合>/collection.yaml 的 publish/symbols 声明；
根部 site.publish 控制门户与保留前缀。正文、索引及共享资源随目标发布。

缓存策略（s3.cacheControl，见 project.yaml）：
  - HTML 页面：Cache-Control: no-cache, max-age=0 —— 浏览器每次重新验证，
    更新后无需强制刷新（Cmd+Shift+R）就能看到最新版；
    验证命中时 304 复用本地缓存，不会重下正文。
  - 全文索引 full-text-index.json：同样 no-cache, max-age=0。索引不带版本号，
    上传新索引后必须让浏览器重新验证，否则永远读到旧索引。
    验证命中 304 时复用本地清单；摘要命名的分片使用一年 immutable 缓存。
  不同网关可能重写已签名请求的响应头。使用独立的对象元数据记录写入策略，
  让增量比对不依赖 HEAD 的缓存行为。

上传策略：
  - 默认从编译回执投影对象、从 CAS 读取字节。成功传输的字节与策略身份保存在发布指纹，
    相同输入不再 LIST、HEAD 或 PUT；PRE 改写与压缩策略均参与身份。
  - 发布成功后立即回收已退役对象，保护当前版本、其他集合与在途引用。
    --all 在全站提交后释放被替换代并盘点命名空间，保留当前与真实在途引用。
    内容寻址资源和旧出版日志属于编译器保留路径；其他可变对象必须有
    本发布器的归属标记才会删除。正式模式始终保留 pre/ 与显式保留前缀。
  - 多文件并发 PUT（真实客户端使用独立进程签名、编码与传输；总通道数由
    _UPLOAD_WORKERS 限定，进程数另受 _UPLOAD_PROCESSES 上限约束），单文件仍为一次 put_object
  - 设置 Content-Type: text/html; charset=utf-8
  - 上传失败不执行清理；成功上传后的清理失败记为待维护，不推翻已发布结果

用法：
  python3 upload_to_s3.py --all              # 显式增量上传全部可发布集合
  python3 upload_to_s3.py -c team/main      # 只上传 team/main 集合
  make publish SCOPE=team/main PRE=1        # 构建并发布所选集合到 pre/
  python3 upload_to_s3.py --delete-target pre        # 删除整个远端 pre/；可配 --dry-run
  python3 upload_to_s3.py --delete-target production # 删除本项目正式发布命名空间
  make publish SCOPE=all DRY_RUN=1          # 预览正式和 PRE 的上传与回收
  python3 upload_to_s3.py -c team/main --dry-run # 预览不实际上传（按前缀汇总）
  python3 upload_to_s3.py -c team/main --dry-run -v # 预览并逐文件列出上传计划
"""

import base64
import gzip
import hashlib
import json
import mimetypes
import multiprocessing
import os
import re
import subprocess
import sys
import time
import urllib.request
import uuid
import zlib
from collections import ChainMap
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from functools import partial
from pathlib import Path

from git_worktree import primary_checkout
from publication_manifest import publication_bootstrap_policy
from task_progress import Task, ensure_progress

from config import (
    build_cache_dir,
    load_collections,
    load_config,
    project_root,
)

# Python tables do not consistently include WOFF2.
mimetypes.add_type("font/woff2", ".woff2")

# 项目路径
_PROJECT_ROOT = project_root()


def _frozen_publication():
    """Publication consumes the committed configuration, not today's sources."""
    from publication_manifest import committed_receipt

    cache = build_cache_dir(_PROJECT_ROOT)
    inputs = committed_receipt(
        _PROJECT_ROOT,
        {"site": {"buildCacheDir": os.path.relpath(cache, _PROJECT_ROOT)}},
        optional=True,
        output_root=os.environ.get("AIRI_COMPILER_OUTPUT_ROOT") or cache / "publication",
    )
    return inputs["receipt"]["publication"] if inputs else None


_FROZEN_PUBLICATION = publication_bootstrap_policy()
# Destination preflight precedes the build that can repair an old output.
if _FROZEN_PUBLICATION is None and sys.argv[1:] != ["--preflight"]:
    _FROZEN_PUBLICATION = _frozen_publication()
_CFG = _FROZEN_PUBLICATION["config"] if _FROZEN_PUBLICATION else load_config()
_DIST_DIR = os.environ.get("AIRI_COMPILER_OUTPUT_ROOT") or os.path.join(
    _PROJECT_ROOT,
    os.path.join(_CFG["site"]["buildCacheDir"], "publication"),
)
_SOURCE_DIR = os.path.join(_PROJECT_ROOT, _CFG["site"]["srcRoot"])
_PRE_DIR = "pre"
# Never derive this from user-supplied paths. The only alternate publication root is pre/.
_REMOTE_PREFIX = ""

# S3 配置（集中配置 project.yaml，见 srcs/ops/config.py）
_ENDPOINT = _CFG["s3"]["endpoint"]
_BUCKET = _CFG["s3"]["bucket"]
_REGION = _CFG["s3"]["region"]
_SIGNATURE_VERSION = _CFG["s3"]["signatureVersion"]
_CACHE_CONTROL = _CFG["s3"]["cacheControl"]
# 用独立的元数据键避免与网关管理的响应头冲突。
_CACHE_POLICY_META = "cachepolicy"
# 本次写入的 Content-Encoding 记在这个用户元数据键里，同样不能叫 content-encoding
# （与 cachepolicy 同理，网关会丢掉与自管响应头同名的键）。增量判断要读它：只比
# sha256 的话，压缩策略开关切换后所有对象都会被误判成 unchanged，永远传不上去。
_ENCODING_META = "enc"
# Explicit ownership, not an inference from a filename, extension or prefix.
# Unmarked legacy/foreign objects remain untouched by cleanup.
_OWNER_META = "airiowner"
_OWNER_VALUE = "airi-docs-publisher/v1"
# 内容寻址产物的判据：文件名就是内容的 sha256，因此字节永不改变。
# 内容摘要命名仅决定缓存头、压缩与上传顺序；删除范围另由编译器专用路径判定。
_MEDIA_RESOURCE_RE = re.compile(
    r"(?:^|/)media-assets/[a-f0-9]{64}\.(?:png|jpe?g|webp|gif|svg|avif|mp4|m4v|webm|ogv|inspection\.json)$"
)
_CONTENT_ADDRESSED_RE = re.compile(
    r"(?:^|/)(?:[a-f0-9]{64}\.(?:bin|json|css|js|woff2|txt)|search-release-[a-f0-9]{64}\.json)$"
)
# 只压可观收益的文本类；内容寻址的 *.bin 是压缩载荷或分帧压缩载荷，重压几乎零收益。
_COMPRESSIBLE_SUFFIXES = (".html", ".json", ".css", ".js", ".mjs", ".svg", ".txt")
_COMPRESS_LEVEL = 6
# 默认 auto；匿名 HTTP 回读成功后启用，必须先证明网关会把
# Content-Encoding 原样回给匿名读者，否则读者拿到的是 gzip 二进制乱码。
_COMPRESS_ENABLED = False
_PAGE_RECORD_GZIP = False
# 由 --verbose 决定：dry-run 的逐文件清单默认不打印，只给前缀汇总。
_VERBOSE = False
# 预览清理时每个前缀最多逐条列出多少个对象；只截断列表，不改变删除范围。
_CLEANUP_SAMPLE_LIMIT = 20
_INDEX_FILE = _CFG["site"]["indexFile"]
# 产物版本清单：读者开着旧页面时靠它发现自己已经过期（site.releaseFile）。
_RELEASE_FILE = _CFG["site"]["releaseFile"]
_PORTAL = _CFG["site"]["portal"]
# 集合是否发布由 collection.yaml 决定，根配置仅声明门户与保留前缀。
_PUBLISH = _CFG["site"]["publish"]


_PROCESS_CEILING = 32
_THREADS_PER_PROCESS = 8


def _positive_int(name, default):
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = int(raw)
    except ValueError:
        raise SystemExit(f"错误：{name} 必须是整数，收到 {raw!r}") from None
    if value < 1:
        raise SystemExit(f"错误：{name} 必须是不小于 1 的整数，收到 {value}")
    return value


def _upload_processes():
    """进程隔离签名和编码开销，每个进程内部用线程重叠网络往返。"""
    return _positive_int("AIRI_UPLOAD_PROCESSES", min(os.cpu_count() or 1, _PROCESS_CEILING))


def _upload_workers():
    """Bound source retention and transfer by the available CPU allocation.

    The compiler transport further caps this by its admitted worker budget.
    An explicit AIRI_UPLOAD_WORKERS remains authoritative within that budget.
    Manifest source IO uses this many threads; real SDK transfers partition
    the same total channel budget across isolated client processes.
    """
    try:
        available = len(os.sched_getaffinity(0))
    except (AttributeError, OSError):
        available = os.cpu_count() or 1
    return _positive_int("AIRI_UPLOAD_WORKERS", max(1, available))


_UPLOAD_PROCESSES = _upload_processes()
_UPLOAD_WORKERS = _upload_workers()
# 上传范围由已提交回执的集合及公开策略确定，集合 id 即
# bucket 前缀（与编译路由同源：docs/team/main → dist/team/main → 前缀 team/main/）。
# collection.yaml 中 publish=false 的集合默认只留在本地。


def _remote_key(key):
    return _REMOTE_PREFIX + key


def _validate_navigation_manifest(collection, manifest, outputs):
    if (
        not isinstance(manifest, dict)
        or manifest.get("version") != 1
        or manifest.get("kind") != "symbol-resources"
        or manifest.get("collection") != collection
    ):
        raise ValueError(f"invalid navigation manifest: {collection}")
    runtime = manifest.get("runtime")
    resources = manifest.get("resources")
    projects = manifest.get("projects")
    if (
        not isinstance(runtime, str)
        or not re.fullmatch(r"[a-f0-9]{64}", runtime)
        or not isinstance(resources, list)
        or not resources
        or any(not isinstance(name, str) for name in resources)
        or resources != sorted(set(resources))
        or not isinstance(projects, dict)
        or f"symbol-assets/{runtime}.js" not in resources
    ):
        raise ValueError(f"invalid navigation resource closure: {collection}")
    for name in resources:
        if not re.fullmatch(r"(?:symbol-assets|symbol-packs|symbol-records)/[a-f0-9]{64}\.js", name):
            raise ValueError(f"invalid navigation resource path: {collection}")
        if outputs.get(name) != name.rsplit("/", 1)[-1].removesuffix(".js"):
            raise ValueError(f"missing navigation resource {name}: {collection}")
    delivery = manifest.get("delivery")
    contexts = None
    direct_roots = None
    if delivery is not None:

        def valid_ref(ref, limit):
            return (
                isinstance(ref, dict)
                and set(ref) == {"hash", "data", "bytes"}
                and all(
                    isinstance(ref.get(key), str) and re.fullmatch(r"[a-f0-9]{64}", ref[key])
                    for key in ("hash", "data")
                )
                and type(ref.get("bytes")) is int
                and 0 < ref["bytes"] <= limit
            )

        if isinstance(delivery, dict) and delivery.get("version") == 2:
            if (
                delivery.get("format") != "airi-navigation-record/1"
                or not isinstance(delivery.get("implementation"), str)
                or not re.fullmatch(r"[a-f0-9]{64}", delivery["implementation"])
                or not isinstance(delivery.get("indexes"), list)
                or any(not valid_ref(ref, 256 * 1024) for ref in delivery["indexes"])
                or not isinstance(delivery.get("roots"), dict)
            ):
                raise ValueError(f"invalid direct navigation delivery: {collection}")
            indexes = {ref["hash"] for ref in delivery["indexes"]}
            direct_roots = delivery["roots"]
            if len(indexes) != len(delivery["indexes"]) or set(direct_roots) != indexes:
                raise ValueError(f"direct navigation roots differ from indexes: {collection}")
            for location in direct_roots.values():
                if (
                    not isinstance(location, dict)
                    or set(location) != {"pack", "hash", "offset", "bytes"}
                    or any(
                        not isinstance(location.get(field), str)
                        or not re.fullmatch(r"[a-f0-9]{64}", location[field])
                        for field in ("pack", "hash")
                    )
                    or type(location.get("offset")) is not int
                    or location["offset"] < 0
                    or location["offset"] % 3
                    or type(location.get("bytes")) is not int
                    or location["bytes"] < 16
                    or location["offset"] + location["bytes"] > 1024 * 1024 - 1
                    or f"symbol-records/{location['pack']}.js" not in resources
                ):
                    raise ValueError(f"invalid/missing direct navigation root pack: {collection}")
        else:
            if (
                not isinstance(delivery, dict)
                or delivery.get("version") != 1
                or not isinstance(delivery.get("implementation"), str)
                or not re.fullmatch(r"[a-f0-9]{64}", delivery["implementation"])
                or not isinstance(delivery.get("indexes"), list)
                or any(not valid_ref(ref, 256 * 1024) for ref in delivery["indexes"])
                or not isinstance(delivery.get("contexts"), dict)
            ):
                raise ValueError(f"invalid navigation pack delivery: {collection}")
            indexes = {ref["hash"] for ref in delivery["indexes"]}
            contexts = delivery["contexts"]
            if len(indexes) != len(delivery["indexes"]) or set(contexts) != indexes:
                raise ValueError(f"navigation pack contexts differ from index roots: {collection}")
            resource_names = set(resources)
            for ref in contexts.values():
                if not valid_ref(ref, 1024 * 1024) or f"symbol-packs/{ref['hash']}.js" not in resource_names:
                    raise ValueError(f"missing navigation pack context: {collection}")
    project_roots = set()
    for project in projects.values():
        if (
            not isinstance(project, dict)
            or not isinstance(project.get("root"), str)
            or not re.fullmatch(r"[a-f0-9]{64}", project["root"])
        ):
            raise ValueError(f"invalid navigation project root: {collection}")
        project_roots.add(project["root"])
        if (
            contexts is None
            and direct_roots is None
            and f"symbol-assets/{project['root']}.js" not in resources
        ):
            raise ValueError(f"missing navigation project root: {collection}")
        if contexts is not None and project["root"] not in contexts:
            raise ValueError(f"missing navigation project context: {collection}")
        if not isinstance(project.get("coverage"), dict):
            raise ValueError(f"invalid navigation coverage: {collection}")
    # Delivery also owns repository-browser roots. They are declared in its
    # indexes and authenticated above; projects describes the semantic roots.
    # Every semantic project must be delivered, but it is not the whole set.
    if direct_roots is not None and not project_roots.issubset(direct_roots):
        raise ValueError(f"missing direct navigation project root: {collection}")
    if contexts is not None and not project_roots.issubset(contexts):
        raise ValueError(f"missing navigation pack project root: {collection}")


def _publication_scope(requested=None, *, inputs=None):
    """Select default release collections, or an explicit PRE collection."""
    from publication_manifest import committed_inputs

    inputs = inputs or committed_inputs(sys.modules[__name__])
    selected = []
    available = inputs["receipt"]["collections"]
    configs = inputs["receipt"]["publication"]["collections"]
    allow_preview = _REMOTE_PREFIX == _PRE_DIR + "/"
    # Source configuration owns the namespace, not arbitrary old dist folders.
    # Keep unknown fixtures untouched, but never select or upload them implicitly.
    candidates = (
        sorted(set(requested))
        if requested is not None
        else sorted(
            name
            for name, config in configs.items()
            if (
                config.get("publish") is False and config.get("previewPublish") is True
                if allow_preview
                else config.get("publish") is True
            )
            and not any(
                name == prefix or name.startswith(prefix + "/")
                for prefix in _CFG.get("collections", {}).get("excludeDefault", [])
            )
        )
    )
    if requested is None:
        orphaned = sorted(set(available) - set(configs))
        if orphaned:
            print(
                "[publish] 忽略没有来源配置的本地产物（不上传、不删除）: " + ", ".join(orphaned),
                file=sys.stderr,
            )
    failures = []
    for collection in candidates:
        try:
            _validate_publication_collection(collection, available, configs, allow_preview, inputs=inputs)
        except ValueError as error:
            failures.append(str(error))
            continue
        selected.append(collection)
    if failures:
        raise ValueError("\n".join(failures))
    return selected


def _validate_publication_collection(collection, available, configs, allow_preview, *, inputs):
    """Validate all independent collections before any external write occurs."""
    from publication_manifest import collection_publishable, owned_outputs

    if collection not in available:
        raise ValueError(f"unknown publication collection: {collection}")
    config = configs.get(collection)
    if config is None:
        raise ValueError(f"missing collection configuration: {collection}")
    if type(config.get("publish")) is not bool or config.get("symbols") not in {
        "off",
        "optional",
        "required",
    }:
        raise ValueError(f"invalid publish/symbols configuration: {collection}")
    if not collection_publishable(config, explicit_pre=allow_preview):
        raise ValueError(f"collection is not publishable for this destination: {collection}")

    outputs = ChainMap(
        owned_outputs(inputs, available[collection]), owned_outputs(inputs, inputs["receipt"].get("root", {}))
    )
    navigation = collection + "/symbol-resources.json"
    has_navigation = navigation in outputs
    if config["symbols"] == "required" and not has_navigation:
        gates = available[collection].get("gates", {})
        semantics = gates.get("semantics", [])
        declared_degradation = (
            gates.get("policy") in {"frozen-local-degradation/1", "frozen-local-degradation/2"}
            and isinstance(semantics, list)
            and bool(semantics)
            and any(unit.get("state") == "degraded" for unit in semantics)
            and all(unit.get("state") in {"degraded", "maintenance", "retired-binding"} for unit in semantics)
        )
        if not declared_degradation:
            raise ValueError(f"required navigation manifest missing: {collection} (no declared degradation)")
    if config["symbols"] == "off" and has_navigation:
        raise ValueError(f"symbols=off collection contains navigation: {collection}")
    if has_navigation:
        digest = outputs[navigation]
        file = inputs["artifactRoot"] / "blobs" / digest[:2] / digest
        encoded = file.read_bytes()
        if hashlib.sha256(encoded).hexdigest() != digest:
            raise ValueError(f"corrupt navigation manifest: {collection}")
        _validate_navigation_manifest(collection, json.loads(encoded), outputs)


def _preserved_prefixes():
    """全量盘点时保留显式配置的一级前缀与 pre/。"""
    return set(_PUBLISH["preservePrefixes"]) | {_PRE_DIR}


def _first(names, source):
    """从映射中按顺序取第一个非空值（环境变量名见配置 s3.credentials）。"""
    for name in names:
        value = source.get(name)
        if value:
            return value
    return None


def _load_local_credentials(config=None):
    """从环境变量或凭证文件加载 AK/SK（文件路径/变量名见配置 s3.credentials）。"""
    cred = (_CFG if config is None else config)["s3"]["credentials"]

    ak = _first(cred["accessKeyEnvVars"], os.environ)
    sk = _first(cred["secretKeyEnvVars"], os.environ)
    if ak and sk:
        return ak, sk

    credential_path = Path(os.environ.get("AIRI_DOCS_S3_CREDENTIALS_FILE") or cred["file"])
    root = Path(_PROJECT_ROOT).resolve()
    env_file = root / credential_path
    if not env_file.exists() and not env_file.is_symlink() and not credential_path.is_absolute():
        primary = primary_checkout(root)
        if primary is not None:
            env_file = primary / credential_path
    if env_file.is_file():
        env_vars = {}
        with open(env_file) as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    k, v = line.split("=", 1)
                    env_vars[k.strip()] = v.strip().strip("\"'")
        ak = _first(cred["accessKeyEnvVars"], env_vars)
        sk = _first(cred["secretKeyEnvVars"], env_vars)
        if ak and sk:
            return ak, sk

    return None, None


def _load_credentials(config=None):
    from publication.publication_route import RELAY_IDENTITY, relay_settings

    credentials = _load_local_credentials(config)
    if all(credentials) or not relay_settings():
        return credentials
    return RELAY_IDENTITY


def _add_delete_md5(request, **kwargs):
    """按实际序列化出的请求体补上旧版 Content-MD5（DeleteObjects 网关要求）。

    新版 botocore 对 DeleteObjects 只发 x-amz-checksum-crc32，不再自动计算
    Content-MD5，一些网关会以 MissingContentMD5 拒绝；该头不能由 checksum
    配置项恢复，只能在发送前按真实请求体字节计算补上。"""
    body = request.body
    if isinstance(body, bytes):
        raw = body
    else:
        data = body.read()
        body.seek(0)
        raw = data
    request.headers["Content-MD5"] = base64.b64encode(hashlib.md5(raw).digest()).decode("ascii")


def _create_client(ak, sk, *, endpoint=None, region=None, signature=None, preflight=False):
    """创建 boto3 S3 客户端（兼容 S3 协议）。

    由 publication_route 显式选择直连或 SSH 中转，避免 botocore 为目标端点
    继承系统代理。发布主机的凭证缺省时由已配置的 SSH 签名进程提供签名。

    对限流响应采用自适应退避，保留已配置的最大并发度。
    """
    import boto3
    from botocore.client import Config
    from publication.publication_route import client_options

    endpoint = endpoint or _ENDPOINT
    client = boto3.client(
        "s3",
        endpoint_url=endpoint,
        aws_access_key_id=ak,
        aws_secret_access_key=sk,
        config=Config(
            **client_options(endpoint, signature or _SIGNATURE_VERSION, (ak, sk)),
            max_pool_connections=_UPLOAD_WORKERS,
            **(
                {
                    "connect_timeout": 5,
                    "read_timeout": 10,
                    "retries": {"mode": "standard", "total_max_attempts": 1},
                }
                if preflight
                else {"retries": {"mode": "adaptive", "max_attempts": 10}}
            ),
        ),
        region_name=region or _REGION,
    )
    client.meta.events.register("before-send.s3.DeleteObjects", _add_delete_md5)
    # A process pool must reconstruct this client's actual identity, not ambient credentials.
    client._airi_process_spec = (
        ak,
        sk,
        endpoint or _ENDPOINT,
        region or _REGION,
        signature or _SIGNATURE_VERSION,
    )
    return client


def _sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def _content_addressed(rel_key):
    """内容寻址产物：文件名即内容的 sha256 摘要，字节不可变。

    构建端的 search-assets/、content-shards/、search-seeds/ 和单文档覆盖段的
    search-release-<sha256>.json 都遵循这个命名，
    因此这一个判据决定缓存与上传顺序。旧内容在不属于新产物清单时可删除。
    """
    return bool(
        _MEDIA_RESOURCE_RE.search(rel_key) or _CONTENT_ADDRESSED_RE.search(rel_key)
    ) and not re.search(r"(?:^|/)reading-map/[a-f0-9]{64}\.(?:json|js)$", rel_key)


def resource_identity(key, digest, declared=None):
    """Compiler ownership plus a checked byte address authorizes immutability."""
    from publication.publication_wire import LIVE_READER_STYLE, READER_STYLE_BODY

    if declared not in (None, "content", "mutable"):
        raise ValueError("unknown publication resource kind")
    recipe = bool(re.search(r"(?:^|/)reading-map/[a-f0-9]{64}\.(?:json|js)$", key))
    basename = key.rsplit("/", 1)[-1].removeprefix("search-release-")
    matches = basename.split(".", 1)[0] == digest
    if declared == "content" and (not matches or recipe):
        raise ValueError("declared immutable resource is not byte addressed: " + key)
    known = bool(
        _MEDIA_RESOURCE_RE.search(key)
        or READER_STYLE_BODY.search(key)
        or re.search(
            r"(?:^|/)(?:_assets|symbol-assets|symbol-packs|symbol-records|symbol-index|search-assets|content-shards|toc-ranges|search-seeds|reading-map)/[a-f0-9]{64}\.(?:bin|json|css|js|woff2|txt)$",
            key,
        )
        or re.search(r"(?:^|/)search-release-[a-f0-9]{64}\.json$", key)
    )
    immutable = declared != "mutable" and not recipe and matches and (declared == "content" or known)
    # A new reader page can refer to this mutable script as soon as it appears.
    return {"immutable": immutable, "phase": 0 if immutable or LIVE_READER_STYLE.search(key) else 1}


def _missing_object(error):
    response = getattr(error, "response", None) or {}
    code = str(response.get("Error", {}).get("Code", ""))
    status = response.get("ResponseMetadata", {}).get("HTTPStatusCode")
    return code in {"404", "NoSuchKey", "NotFound"} or status == 404


def _reserved_compiler_key(logical, collections):
    from publication.publication_wire import LIVE_READER_STYLE, READER_STYLE_BODY

    if LIVE_READER_STYLE.fullmatch(logical) or READER_STYLE_BODY.fullmatch(logical):
        return True
    if _MEDIA_RESOURCE_RE.fullmatch(logical):
        return True
    if re.fullmatch(
        r"(?:_assets|content-shards|toc-ranges|search-seeds|symbol-assets|symbol-packs|symbol-records)/[a-f0-9]{64}\.(?:bin|json|css|js|woff2|txt)",
        logical,
    ):
        return True
    for collection in collections:
        if logical.startswith(collection + "/"):
            relative = logical[len(collection) + 1 :]
            if (
                _MEDIA_RESOURCE_RE.fullmatch(relative)
                or re.fullmatch(
                    r"(?:search-assets|content-shards|toc-ranges|search-seeds)/[a-f0-9]{64}\.(?:bin|json|css|js)",
                    relative,
                )
                or re.fullmatch(r"search-release-[a-f0-9]{64}\.json", relative)
                or relative.startswith("search-releases/")
            ):
                return True
    return False


def _ownership_reason(logical, collections, *, ledger_owned=False):
    """候选对象的归属判据，供预览逐条说明「这个为什么会被删」。"""
    if ledger_owned:
        return "历史发布回执"
    if _reserved_compiler_key(logical, collections):
        return "编译器专用路径"
    return f"{_OWNER_META} 元数据"


def _cleanup_candidates(client, keep_keys, *, collections=(), ledger_keys=(), progress):
    """Read-only ownership proof. Resolve all candidates before any deletion."""
    preserved = _preserved_prefixes()
    # 分两段：先按分页顺序把「谁也拦不住」的对象与「要问远端」的对象一起记下来，
    # 再并行问。两段分开是为了保住**顺序**——候选列表决定删除顺序、dry-run 的逐条
    # 清单与按前缀汇总，一旦顺序随调度浮动，同一份远端状态每次预览的读法就不同了。
    entries = []
    scanned = progress.meter("listed", unit="对象")
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=_BUCKET, Prefix=_REMOTE_PREFIX):
        for obj in page.get("Contents", []):
            key = obj["Key"]
            logical = key[len(_REMOTE_PREFIX) :] if key.startswith(_REMOTE_PREFIX) else key
            if (
                not key.startswith(_REMOTE_PREFIX)
                or key in keep_keys
                or logical.split("/", 1)[0] in (preserved - ({_PRE_DIR} if _REMOTE_PREFIX else set()))
            ):
                continue
            proved = key in ledger_keys or _reserved_compiler_key(logical, collections)
            entries.append((obj, None if proved else key))
        scanned.add(len(page.get("Contents", [])))
        progress.current(f"{len(entries)} 个待核对对象")
    scanned.seal()

    # HEAD 是网络往返，陈旧对象动辄上万：逐个问等于把往返延迟累加成分钟级。这些请求
    # 互不相干且只读，所以整批摊开做（跨进程，见 _transfer_map）；结果按输入下标写回，
    # 候选顺序与逐条时完全一致。
    probes = sum(key is not None for _, key in entries)
    with progress.phase(
        "核对回收归属",
        object=f"{len(entries)} 个候选，{probes} 个需读取元数据",
        capability="opaque",
        reason="等待并发归属查询返回",
    ) as ownership:
        result = [obj for obj in _transfer_map(client, entries) if obj is not None]
        ownership.current(f"确认归属 {len(result)} 个，保留 {len(entries) - len(result)} 个")
        return result


def _clean_remote(client, keep_keys, *, dry_run=False, collections=(), ledger_keys=()):
    """Remove obsolete compiler resources after successful publication.

    Unknown mutable objects still require an ownership marker. The configured
    compiler-only resource paths and old search journals are owned by namespace.
    """
    pending = []
    summary = {}
    samples = {}
    sizes = {}
    with Task("列举远端对象", object=_REMOTE_PREFIX or "正式站") as progress:
        candidates = _cleanup_candidates(
            client, keep_keys, collections=collections, ledger_keys=ledger_keys, progress=progress
        )
    for obj in candidates:
        key = obj["Key"]
        logical = key[len(_REMOTE_PREFIX) :] if key.startswith(_REMOTE_PREFIX) else key
        group = logical.split("/", 1)[0] if "/" in logical else "(根目录文件)"
        count, size = summary.get(group, (0, 0))
        summary[group] = (count + 1, size + obj.get("Size", 0))
        # 预览时逐条列出归属判定结果：删除范围要么看得见，要么别删。
        if _VERBOSE and dry_run and len(samples.setdefault(group, [])) < _CLEANUP_SAMPLE_LIMIT:
            reason = _ownership_reason(logical, collections, ledger_owned=key in ledger_keys)
            samples[group].append(f"{logical}（{reason}）")
        pending.append(key)
        sizes[key] = obj.get("Size", 0)
    if dry_run:
        for group in sorted(samples):
            for line in samples[group]:
                print(f"      {line}")
            total = summary[group][0]
            if total > len(samples[group]):
                print(f"      …其余 {total - len(samples[group])} 个同类对象略")
        return summary
    from publication.publication_destination import delete_objects

    with Task("复核并回收陈旧对象", total=len(pending), unit="候选") as cleanup:

        def report(checked, removed):
            cleanup.update(completed=checked, object=f"已删除 {removed} 个，保留 {checked - removed} 个")

        deleted = delete_objects(
            sys.modules[__name__], client, pending, _REMOTE_PREFIX, preserve_live=True, on_progress=report
        )
    summary = {}
    for key in deleted:
        logical = key[len(_REMOTE_PREFIX) :] if key.startswith(_REMOTE_PREFIX) else key
        group = logical.split("/", 1)[0] if "/" in logical else "(根目录文件)"
        count, size = summary.get(group, (0, 0))
        summary[group] = count + 1, size + sizes[key]
    return summary


def _delete_target_scope(target):
    """把用户可见目标解析成精确前缀/根文件；不接受任意 bucket 前缀。"""
    collections = {
        entry["id"]: entry["config"]
        for entry in load_collections(include_excluded=True)
        if entry["config"].get("publish") is True or entry["config"].get("previewPublish") is True
    }
    shared = [
        "_assets",
        "content-shards",
        "toc-ranges",
        "search-seeds",
        "symbol-assets",
        "symbol-packs",
        "symbol-records",
    ]
    if target == _PRE_DIR:
        return [_PRE_DIR + "/"], []
    if target == "production":
        published = [name for name, config in collections.items() if config.get("publish") is True]
        prefixes = [f"{name}/" for name in [*published, *shared]]
        roots = [_PORTAL["output"], _INDEX_FILE, _INDEX_FILE + ".js", _RELEASE_FILE]
        if "intro" in _PORTAL:
            roots.append(_PORTAL["intro"]["output"])
        return prefixes, roots
    if target in collections or (
        target.startswith(_PRE_DIR + "/") and target.removeprefix(_PRE_DIR + "/") in collections
    ):
        return [target + "/"], []
    raise ValueError(f"未知删除目标 {target!r}；请选择 pre、production 或已登记的集合 ID（可用 pre/ 前缀）")


def delete_remote_target(client, target, dry_run=False):
    """删除一个经过解析的发布目标；先完整列举并验证边界，再发出任何删除。"""
    prefixes, root_keys = _delete_target_scope(target)
    objects = {}
    for prefix in prefixes:
        for page in client.get_paginator("list_objects_v2").paginate(Bucket=_BUCKET, Prefix=prefix):
            for obj in page.get("Contents", []):
                key = obj["Key"]
                if not key.startswith(prefix):
                    raise ValueError(f"out-of-scope key returned during {target} cleanup: {key}")
                objects[key] = obj
    for root_key in root_keys:
        for page in client.get_paginator("list_objects_v2").paginate(Bucket=_BUCKET, Prefix=root_key):
            for obj in page.get("Contents", []):
                if obj["Key"] == root_key:
                    objects[root_key] = obj
    keys = sorted(objects)
    size = sum(objects[key].get("Size", 0) for key in keys)
    print(f"{target} 清理范围: {len(keys)} 个对象, {size / 1048576:.1f} MiB")
    if dry_run:
        print("[dry-run] 未删除任何对象")
        return len(keys)
    from publication.publication_destination import delete_objects

    pre = target == _PRE_DIR or target.startswith(_PRE_DIR + "/")
    delete_objects(sys.modules[__name__], client, keys, "pre/" if pre else "")
    print(f"已删除 {target}：{len(keys)} 个对象")
    return len(keys)


def _content_type_for(path):
    from publication.publication_wire import content_type

    return content_type(path)


def _cache_control_for(rel_key, *, immutable=None):
    from publication.publication_wire import cache_control, settings

    return cache_control(
        rel_key,
        settings(sys.modules[__name__]),
        _content_addressed(rel_key) if immutable is None else immutable,
    )


def _compressible(rel_key):
    from publication.publication_wire import compressible, settings

    return compressible(rel_key, settings(sys.modules[__name__]))


def _encoding_for(rel_key):
    from publication.publication_wire import encoding, settings

    return encoding(rel_key, settings(sys.modules[__name__]))


def configure_compression(client, mode, *, page_records=True, **options):
    global _COMPRESS_ENABLED, _PAGE_RECORD_GZIP
    text = _compression_policy(client, mode, **options)
    if text is None:
        return False
    # An explicit on bypasses the historical text probe only. The newer
    # octet-stream representation always requires its separate reader proof.
    binary = (
        _compression_policy(client, "auto", page_record=True, **{**options, "output_reference": False})
        if page_records and mode != "off"
        else False
    )
    if binary is None:
        return False
    _COMPRESS_ENABLED, _PAGE_RECORD_GZIP = text, binary
    return True


def _compression_policy(
    client,
    mode,
    *,
    dry_run=False,
    target_scope=None,
    nonblocking=False,
    output_reference=True,
    page_record=False,
):
    """Reuse the destination's recorded gateway capability between publishes."""
    if dry_run or client is None or mode == "off":
        return False
    if mode == "on":
        return True
    import fcntl

    import build_stamp
    from publication.publication_destination import attach_output_reference, destination, ledger_file
    from publication_manifest import canonical, sha

    stamp = ledger_file(sys.modules[__name__], target_scope=target_scope)
    identity, _ = destination(sys.modules[__name__], target_scope)
    if output_reference:
        attach_output_reference(sys.modules[__name__], stamp, identity)
    stamp.parent.mkdir(parents=True, exist_ok=True)
    profile = ["content-encoding-probe/2", _ENDPOINT, _BUCKET, _REMOTE_PREFIX, target_scope]
    if page_record:
        profile.append("content-shards/.bin:application/octet-stream")
    key = sha(canonical(profile))

    def read():
        try:
            return json.loads(stamp.read_bytes())
        except FileNotFoundError:
            from publication.publication_destination import state_root
            from publication.publication_retention import restore

            if restore(state_root() / "compiler/shared", stamp):
                return json.loads(stamp.read_bytes())
            return {"v": build_stamp.VERSION}

    def acquire(lock):
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | (fcntl.LOCK_NB if nonblocking else 0))
            return True
        except BlockingIOError:
            return False

    # Let one publisher check the reader, without holding the destination's
    # transfer lock across HTTP. Concurrent staging may defer to prepare.
    with open(str(stamp) + ".content-encoding.lock", "a") as probe_lock:
        if not acquire(probe_lock):
            return None
        with open(str(stamp) + ".publication.lock", "a") as lock:
            if not acquire(lock):
                return None
            known = (
                read().get("publish", {}).get(_REMOTE_PREFIX, {}).get("contentEncodingByTarget", {}).get(key)
            )
            if known is True:
                return True
            if isinstance(known, dict) and known.get("retryAfter", 0) > time.time():
                return False
        enabled = _probe_content_encoding(client, page_record=page_record)
        if enabled is None and known is None:
            return False
        with open(str(stamp) + ".publication.lock", "a") as lock:
            if not acquire(lock):
                return None
            state = read()
            capabilities = (
                state.setdefault("publish", {})
                .setdefault(_REMOTE_PREFIX, {})
                .setdefault("contentEncodingByTarget", {})
            )
            if enabled is None:
                # An inconclusive refresh cannot renew an old capability.
                capabilities.pop(key, None)
            else:
                capabilities[key] = True if enabled else {"retryAfter": time.time() + 24 * 60 * 60}
            from publication.publication_destination import state_root
            from publication.publication_retention import accept

            accept(state_root() / "compiler/shared", stamp, state)
    return enabled is True


def _probe_content_encoding(client, *, page_record=False):
    """探测网关是否把 Content-Encoding 原样回给匿名读者。

    必须用匿名 GET 验证，不能只信 head_object：网关对带 Authorization 的请求会
    改写 Cache-Control（见模块顶部说明），对 Content-Encoding 也可能另有一套。
    最坏情况是网关吞掉这个响应头却照样回 gzip 字节 —— 读者会拿到二进制乱码，
    所以探测不通过就必须退回不压缩。
    """
    nonce = uuid.uuid4().hex
    if page_record:
        plain = json.dumps({"html": ("<p>" + nonce + "</p>") * 64}).encode()
        key = _remote_key(".airi-probe/content-shards/" + hashlib.sha256(plain).hexdigest() + ".bin")
        content_type = "application/octet-stream"
    else:
        plain = ("<!DOCTYPE html><title>" + nonce + "</title>\n").encode() * 32
        key = _remote_key(".airi-probe/content-encoding-" + nonce + ".html")
        content_type = "text/html; charset=utf-8"
    try:
        client.put_object(
            Bucket=_BUCKET,
            Key=key,
            Body=gzip.compress(plain, _COMPRESS_LEVEL, mtime=0),
            ContentType=content_type,
            ContentEncoding="gzip",
            CacheControl="no-store",
        )
        # The SDK's selected route also reaches this reader URL from publishing
        # workstations which need the cluster relay. The HTTP GET is unsigned.
        opener = urllib.request.build_opener(urllib.request.ProxyHandler(client.meta.config.proxies or {}))
        url = f"{_ENDPOINT.rstrip('/')}/{_BUCKET}/{key}"
        request = urllib.request.Request(url, headers={"Accept-Encoding": "gzip"})
        with opener.open(request, timeout=15) as response:
            if response.status != 200:
                return None
            declared = (response.headers.get("Content-Encoding") or "").strip().lower()
            if page_record and response.headers.get_content_type() != content_type:
                print("  [WARN] 匿名 .bin 回读的媒体类型不符，本次按原文上传整页快照。")
                return False
            body = response.read(len(plain) + 1)
        if declared == "gzip" and len(body) < len(plain):
            try:
                if gzip.decompress(body) == plain:
                    return True
            except (OSError, EOFError, zlib.error):
                pass
        if not declared and body == plain:
            print("  [INFO] 网关已解码原文，读者端无 gzip 传输收益，按原文上传。")
        else:
            print(f"  [WARN] 匿名 HTTP 回读未能按 gzip 解码为原始 {content_type} 载荷，按原文上传。")
        return False
    except Exception as error:
        print(f"  [WARN] Content-Encoding 探测未完成，本次按原文传输，下次重试: {error}")
        return None
    finally:
        try:
            client.delete_objects(Bucket=_BUCKET, Delete={"Objects": [{"Key": key}]})
        except Exception as error:
            print(f"  [WARN] 无法清理本次探测对象 {key}: {error}")


def _policy_metadata(digest, content_type, cache_control, encoding=None):
    from publication.publication_wire import metadata, settings

    return metadata(digest, content_type, cache_control, encoding, settings(sys.modules[__name__]))


def _ownership_probe(client, entry):
    """认领即返回该对象，不认领返回 None——把判定与取值合成一步，调用方就不必再对齐两份列表。"""
    obj, key = entry
    if key is None:
        return obj
    try:
        head = client.head_object(Bucket=_BUCKET, Key=key)
    except Exception as error:
        if _missing_object(error):
            return None
        raise
    metadata = {str(k).lower(): str(v) for k, v in (head.get("Metadata") or {}).items()}
    return obj if metadata.get(_OWNER_META) == _OWNER_VALUE else None


_PROC_POOL = None
_PROC_POOL_SPEC = None


def _proc_init(remote_prefix, spec):
    """Recreate private connections with the parent's explicit client identity."""
    global _PROC_CLIENT, _REMOTE_PREFIX, _UPLOAD_WORKERS
    _REMOTE_PREFIX = remote_prefix
    # Ownership checks use the per-process thread default.
    _UPLOAD_WORKERS = _positive_int("AIRI_UPLOAD_WORKERS", _THREADS_PER_PROCESS)
    ak, sk, endpoint, region, signature = spec
    _PROC_CLIENT = _create_client(ak, sk, endpoint=endpoint, region=region, signature=signature)


def _proc_pool(client):
    """Reuse one pool for an identical endpoint, identity and publication namespace."""
    global _PROC_POOL, _PROC_POOL_SPEC
    spec = (client._airi_process_spec, _REMOTE_PREFIX)
    if _PROC_POOL is not None and _PROC_POOL_SPEC != spec:
        _PROC_POOL.shutdown(wait=True)
        _PROC_POOL = None
    if _PROC_POOL is None:
        _PROC_POOL = ProcessPoolExecutor(
            max_workers=_UPLOAD_PROCESSES,
            # Publication has live background threads and SQLite readers by now.
            # Never inherit their locks into cleanup workers.
            mp_context=multiprocessing.get_context("spawn"),
            initializer=_proc_init,
            initargs=(_REMOTE_PREFIX, client._airi_process_spec),
        )
        _PROC_POOL_SPEC = spec
    return _PROC_POOL


def _proc_chunk(chunk):
    with ThreadPoolExecutor(max_workers=_UPLOAD_WORKERS) as pool:
        return list(pool.map(partial(_ownership_probe, _PROC_CLIENT), chunk))


def _fanout_ok(client):
    """这批活能不能摊到多个进程上：只有真实 boto3 client 才谈得上。

    子进程必须自己按凭证重建 client，而调用方注入的替身（测试的 FakeS3、预览用的空
    client）没有可重建的凭证——硬摊过去只会让子进程建一个与替身无关的真 client。
    所以判据就是「这是不是真的 boto3 client」，替身一律退回进程内线程池。
    """
    if _UPLOAD_PROCESSES <= 1:
        return False
    try:
        from botocore.client import BaseClient
    except ImportError:
        return False
    return isinstance(client, BaseClient) and hasattr(client, "_airi_process_spec")


def _transfer_map(client, items):
    """把一批「一问一答」的活摊开做，返回与 items **同序**的结果。

    连续分片并按顺序拼接，保持预览清单与实际删除的顺序一致。
    """
    if not items:
        return []
    if not _fanout_ok(client):
        with ThreadPoolExecutor(max_workers=_UPLOAD_WORKERS) as pool:
            return list(pool.map(partial(_ownership_probe, client), items))
    size = -(-len(items) // _UPLOAD_PROCESSES)
    chunks = [items[at : at + size] for at in range(0, len(items), size)]
    return [row for part in _proc_pool(client).map(_proc_chunk, chunks) for row in part]


def _transfer_with_progress(client, plan, *, dry_run, **options):
    from publication_manifest import transfer

    if dry_run:
        return transfer(sys.modules[__name__], client, plan, dry_run=True, **options)

    with Task(
        "发布对象",
        object=_REMOTE_PREFIX or "正式站",
        capability="opaque",
        reason="正在核对目标回执与本次提交",
    ) as task:

        def report(row):
            detail = f"上传 {row['uploaded']}，复用 {row['unchanged']}，错误 {row['errors']}"
            if row.get("failedKey"):
                detail += " · " + row["failedKey"]
            task.current(detail)
            task.meter("objects", unit="对象").set(row["completed"], total=row["total"], closed=True)

        up, reused, errors = transfer(sys.modules[__name__], client, plan, on_progress=report, **options)
        if errors:
            task.end("failed")
        else:
            task.current(f"上传 {up}，复用 {reused}，错误 0")
        return up, reused, errors


def upload_accepted_plan(client, plan, dry_run=False, receipt=None):
    """Transfer only accepted keys/bytes using the existing concurrent transport.

    Task-carried proofs survive process-pool dispatch; no process-global
    allowlist, directory traversal, live template rendering or PRE rewriting.
    The transfer records retirements for maintenance after a successful batch.
    """

    from publication_manifest import accepted_plan

    if plan.get("target") != "pre" or _REMOTE_PREFIX != "pre/" or plan.get("bucket") != _BUCKET:
        raise ValueError("accepted transfer destination changed")
    if dry_run and receipt is not None:
        raise ValueError("dry run cannot record transferred objects")
    return _transfer_with_progress(client, accepted_plan(plan), dry_run=dry_run, receipt=receipt)


def _schedule_retirement(client, collections):
    from publication_manifest import retire_after_commit

    from config import node_binary

    pending = retire_after_commit(sys.modules[__name__], client)
    if pending is None:
        return
    scope = [option for name in collections for option in ("--collection", name)] or ["--all"]
    args = [*scope, *(["--pre"] if _REMOTE_PREFIX else [])]
    subprocess.run(
        [
            os.environ.get("AIRI_PUBLICATION_NODE") or node_binary(),
            "srcs/compiler/publication/delivery/publication-maintenance.mjs",
        ],
        cwd=_PROJECT_ROOT,
        input=json.dumps(
            {
                "root": str(Path(_PROJECT_ROOT).resolve()),
                "outputRoot": str(Path(_DIST_DIR).resolve()),
                "target": {"kind": "configured", "args": args},
                "publication": {"config": _CFG},
                "pendingRetirement": pending,
            }
        ),
        text=True,
        stdout=subprocess.DEVNULL,
        check=True,
    )


def main():
    from publication_manifest import renderer_reader

    with renderer_reader(sys.modules[__name__]):
        return _main()


def argument_parser():
    import argparse

    parser = argparse.ArgumentParser(description="上传构建产物到 S3 兼容对象存储（前缀与源目录动态对应）")
    scope = parser.add_mutually_exclusive_group(required=True)
    scope.add_argument("--all", action="store_true", help="发布全部可发布集合，成功后盘点完整命名空间")
    parser.add_argument("--dry-run", action="store_true", help="预览不实际上传")
    parser.add_argument("--pre", action="store_true", help="使用 pre/ 发布命名空间（仍验证冻结产物与范围）")
    scope.add_argument("--accepted-plan", help=argparse.SUPPRESS)
    parser.add_argument("--accepted-plan-sha256", help=argparse.SUPPRESS)
    scope.add_argument(
        "--delete-target",
        metavar="TARGET",
        help="只删除指定发布目标：pre、production、集合 id 或 pre/集合 id；可附加 --dry-run",
    )
    scope.add_argument(
        "-c",
        "--collection",
        action="append",
        dest="collections",
        help="只上传及清理指定集合（可重复）；与 --all 选择其一",
    )
    parser.add_argument("--force-upload", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument(
        "-v", "--verbose", action="store_true", help="dry-run 时逐文件列出上传计划（默认只按前缀汇总）"
    )
    parser.add_argument(
        "--compress",
        choices=["auto", "on", "off"],
        default="auto",
        help="文本产物 gzip 传输编码：auto 匿名回读网关（默认），off 关闭，on 跳过探测",
    )
    return parser


def _main():
    parser = argument_parser()
    # Exact accepted plans cannot write probe keys outside their inventory.
    parser.set_defaults(compress=None)
    args = parser.parse_args()
    global _VERBOSE, _REMOTE_PREFIX
    _VERBOSE = args.verbose
    _REMOTE_PREFIX = _PRE_DIR + "/" if args.pre else ""
    if args.force_upload and not args.all:
        parser.error("全量重传需要 --all")
    accepted_plan = None
    if args.accepted_plan or args.accepted_plan_sha256:
        if not (args.accepted_plan and args.accepted_plan_sha256 and args.pre) or any(
            (
                args.collections,
                args.delete_target,
                args.compress == "auto",
            )
        ):
            parser.error("accepted PRE plan requires an exact scope, no cleanup or compression probe")
        from publication_upload_plan import load_plan

        accepted_plan = load_plan(args.accepted_plan, args.accepted_plan_sha256)
        if accepted_plan["bucket"] != _BUCKET or accepted_plan["endpoint"] != _ENDPOINT:
            parser.error("accepted destination differs from frozen publication configuration")
    args.compress = args.compress or ("off" if accepted_plan else "auto")
    if args.delete_target:
        if args.pre:
            parser.error("--delete-target 只能单独使用，可附加 --dry-run")
        ak, sk = _load_credentials()
        if not ak or not sk:
            parser.error("--delete-target 需要 S3 凭证")
        try:
            delete_remote_target(_create_client(ak, sk), args.delete_target, dry_run=args.dry_run)
        except ValueError as error:
            parser.error(str(error))
        return
    # 全集合同步的预览也需要只读列举 bucket。集合预览只做本地投影。
    needs_remote = args.all or not args.dry_run
    ak, sk = _load_credentials() if needs_remote else ("", "")
    if needs_remote and (not ak or not sk):
        print("错误：未找到 S3 凭证。请设置以下环境变量之一：")
        print("  export S3_AK='your-access-key'")
        print("  export S3_SK='your-secret-key'")
        print("  或创建 .s3env 文件（key=value 格式）")
        if args.dry_run:
            print("预览删除范围需要读取 bucket 清单。")
        sys.exit(1)

    started = time.monotonic()
    destination = f"{_ENDPOINT.rstrip('/')}/{_BUCKET}/{_REMOTE_PREFIX}"
    print(f"{destination}（{'DRY-RUN 预览' if args.dry_run else '上传'}）")
    if args.pre:
        print(f"命名空间:  pre/ 预发布；正式入口 {_ENDPOINT.rstrip('/')}/{_BUCKET}/ 本次既不上传也不清理")
    else:
        print(f"命名空间:  正式（bucket 根）；{_PRE_DIR}/ 与保留前缀本次不会被清理")
    print("清理:      " + ("发布成功后盘点命名空间差集" if args.all else "按回执回收已退役对象"))
    if args.force_upload:
        print("传输:      全量重传本次完整产物")
    if args.dry_run and not args.force_upload:
        # 预览不逐条 HEAD 比对（那正是正式发布耗时的大头，几万次请求），所以本地文件
        # 只能报「候选」，不能报成「将上传」——否则一次稳态发布的预览会显示全站重传，
        # 与实际增量结果正好相反。
        print("比对:      预览不逐条比对远端摘要；下面列的是本地文件，正式发布只重传已变化的")

    client = _create_client(ak, sk) if needs_remote else None

    # 压缩策略必须在任何 PUT 之前定下来：探测要真的写一次并匿名读回，确认网关会把
    # Content-Encoding 原样交给读者。探测不通过就退回不压缩——宁可传得慢，不能让
    # 读者拿到 gzip 乱码。
    # 全集合同步的预览也持有 client（要读远端算范围），
    # 光看 client 是否为 None 会让预览模式偷偷往远端写一个探测对象。
    configure_compression(client, args.compress, dry_run=args.dry_run, page_records=not accepted_plan)
    # 只在降级时提示：显式 off 是用户要的，auto 探测通过是预期，都不值得占一行。
    if client is not None and not args.dry_run and args.compress == "auto" and not _COMPRESS_ENABLED:
        print("压缩上传: 关闭（网关未通过 Content-Encoding 探测，按不压缩传输）")

    collections = []
    if accepted_plan:
        from publication.publication_transfer_receipt import AcceptedTransferReceipt

        receipt = None if args.dry_run else AcceptedTransferReceipt(accepted_plan, args.accepted_plan_sha256)
        try:
            up, unchanged, err = upload_accepted_plan(
                client, accepted_plan, dry_run=args.dry_run, receipt=receipt
            )
        except BaseException as error:
            if receipt is not None:
                print("[transfer-receipt] " + json.dumps(receipt.finish(error=str(error))))
            raise
        else:
            if receipt is not None:
                print("[transfer-receipt] " + json.dumps(receipt.finish()))
    else:
        from publication_manifest import committed_inputs, committed_plan

        with Task("读取发布清单", capability="opaque", reason="正在装配本次提交的发布对象") as task:
            inputs = committed_inputs(sys.modules[__name__])
            collections = _publication_scope(args.collections, inputs=inputs)
            plan = committed_plan(
                sys.modules[__name__],
                collections,
                inputs=inputs,
                # 门户随每次发布上传：它显示的版本号必须与同批的 version.json 一致。
                portal=_PUBLISH["portal"] and (not args.pre or bool(collections)),
                full_site=args.all and not args.pre,
                explicit_selection=args.pre,
                clean_namespace=args.all,
            )
            task.current(f"{len(collections)} 个集合，{len(plan['objects'])} 个候选对象")
        from publication.publication_handoff import report_delivery

        metrics = {"bytes": 0}
        up, unchanged, err = _transfer_with_progress(
            client, plan, dry_run=args.dry_run, force_upload=args.force_upload, metrics=metrics
        )
        # The transfer works on a delta. Its unchanged count excludes stable
        # ownership leaves and may include entire scopes. On a completed sweep
        # the original, deduplicated plan is also the remote cleanup inventory.
        if args.all and not args.dry_run and not err:
            metrics["planned"] = len(plan["objects"])
            unchanged = metrics["planned"] - up
        report_delivery(plan, metrics, up, unchanged, err, dry_run=args.dry_run)

    pruned = 0
    upload_err = err
    if args.all and not upload_err:
        from publication_manifest import release_replaced_publication

        ledger_keys = set()
        known_collections = set(collections)
        try:
            planned = {_remote_key(row["key"]) for row in plan["objects"]}
            if not planned:
                raise ValueError("本次没有任何计划产物")
            with Task(
                "核对仍在使用的对象",
                object=f"{len(planned)} 个计划对象",
                capability="opaque",
                reason="正在合并在用版本与回执",
            ) as task:
                retained = release_replaced_publication(
                    sys.modules[__name__],
                    plan,
                    dry_run=args.dry_run,
                    planned_keys=planned,
                    ledger_keys=ledger_keys,
                    known_collections=known_collections,
                )
                keep = planned | retained
                task.current(f"保留 {len(keep)} 个在用对象")
            print(f"产物差集清理: 保留 {len(keep)} 个在用对象，保留前缀与未确认归属的对象")
            summary = _clean_remote(
                client,
                keep,
                dry_run=args.dry_run,
                collections=sorted(known_collections),
                ledger_keys=ledger_keys,
            )
            verb = "将删除" if args.dry_run else "已删除"
            for group, (count, size) in sorted(summary.items()):
                print(f"  [清理] {verb} {group}：{count} 个对象, {size / 1048576:.1f} MiB")
            pruned = sum(count for count, _size in summary.values())
            reclaimed = sum(size for _count, size in summary.values())
            print(f"  [清理] 合计{verb} {pruned} 个对象, {reclaimed / 2**30:.2f} GiB")
        except Exception as error:
            err += 1
            print(f"  [ERROR] 归属清理失败: {error}")

    if not args.dry_run and not upload_err:
        try:
            _schedule_retirement(client, collections)
        except (OSError, subprocess.CalledProcessError) as error:
            err += 1
            print(f"  [ERROR] 未能登记回收重试: {error}", file=sys.stderr)

    elapsed = time.monotonic() - started
    clean_note = f"{pruned} 个陈旧对象{'将删除' if args.dry_run else '已删除'}" if args.all else "按回执回收"
    if args.dry_run:
        print(f"完成：本地候选 {up} 个文件, {err} 个错误；清理：{clean_note}；用时 {elapsed:.1f}s")
    else:
        print(
            f"完成：{up} 个文件已上传, {unchanged} 个未变化, {err} 个错误；清理：{clean_note}；用时 {elapsed:.1f}s"
        )
        if not accepted_plan:
            print(f"已上传对象正文共 {metrics['bytes']} 字节（编码后）")
    if upload_err:
        print("发布未完成：上传遇到错误即停止，远端仍是上一版可用状态，没有换上指向失败资源的新索引。")
        print(
            "            已上传的对象不回滚、也不必回滚：内容寻址载荷可被下次复用，重跑时未变化的文件会被跳过。"
        )
        print(f"            完整日志与失败对象见上方 [ERROR] 行；目标目录 {destination}")
        sys.exit(1)
    if err:
        if args.dry_run:
            sys.exit(1)
        print(f"发布已提交，回收遇到 {err} 处错误。可以重跑同一发布命令。")
        pending = os.path.join(_PROJECT_ROOT, _CFG["site"]["buildCacheDir"], "maintenance")
        try:
            os.makedirs(pending, exist_ok=True)
            with open(
                os.path.join(pending, "publish-cleanup.json"), "w", encoding="utf-8"
            ) as destination_file:
                json.dump(
                    {
                        "version": 1,
                        "kind": "publish-cleanup",
                        "state": "pending",
                        "committed": True,
                        "errors": err,
                        "namespace": _REMOTE_PREFIX,
                    },
                    destination_file,
                )
        except OSError as error:
            print(f"[warning] committed=true; 无法保存清理任务: {error}", file=sys.stderr)
        sys.exit(1)
    if not args.dry_run:
        print(f"入口:       {destination}{_PORTAL['output']}")


if __name__ == "__main__":
    ensure_progress("发布")
    main()
