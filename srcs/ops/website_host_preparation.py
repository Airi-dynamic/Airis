"""Restore missing local services for the configured desktop website."""

import fcntl
import json
import os
import shutil
import subprocess
import tempfile
import uuid
from pathlib import Path

SERVICES = ("airi-docs-web.service", "airi-docs-tunnel.service")
ORIGIN, TUNNEL = SERVICES
MANAGED_UNIT = "# Created by the docs website publisher.\n"


def service_definitions():
    result = subprocess.run(
        ["systemctl", "--user", "show", "--property=Id,LoadState,FragmentPath", *SERVICES],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    if result.returncode:
        raise ValueError("网站发布需要可用的 systemd 用户服务管理器")
    definitions = {}
    for record in result.stdout.strip().split("\n\n"):
        properties = dict(line.split("=", 1) for line in record.splitlines())
        definitions[properties.get("Id")] = properties
    return definitions


def origin_python():
    script = Path(__file__).resolve().parents[2] / "srcs/scripts/publication/prepare-website-python.mjs"
    result = subprocess.run(["node", str(script)], stdout=subprocess.PIPE, text=True)
    if result.returncode:
        raise ValueError("无法安装网站源站的 Python 验签依赖")
    command = json.loads(result.stdout.splitlines()[-1])
    verification = subprocess.run(
        [
            command,
            "-I",
            "-B",
            "-c",
            "from jwt.algorithms import get_default_algorithms; get_default_algorithms()['RS256']",
        ],
    )
    if verification.returncode:
        raise ValueError("网站源站的 Python 环境无法加载 RS256 验签")
    return Path(command).parent.parent


def ensure_origin_runtime(runtime):
    lock = os.open(runtime.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if (runtime / "bin/python").is_file():
            return
        if runtime.exists() and not runtime.is_symlink():
            raise ValueError("网站源站的 Python 路径已被其他文件占用")
        installed = origin_python()
        temporary = runtime.with_name(f".origin-python-{uuid.uuid4()}")
        try:
            temporary.symlink_to(installed, target_is_directory=True)
            temporary.replace(runtime)
        finally:
            temporary.unlink(missing_ok=True)
    finally:
        os.close(lock)


def tunnel_command():
    command = shutil.which("/usr/bin/cloudflared") or shutil.which("cloudflared")
    if command is None:
        raise ValueError("网站发布需要主机已安装 cloudflared")
    config = Path.home() / ".config/airi-docs-web/tunnel.yml"
    if not config.is_file():
        raise ValueError("请先配置网站专用的 ~/.config/airi-docs-web/tunnel.yml 及其凭据")
    if subprocess.run(
        [command, "tunnel", "--config", str(config), "ingress", "validate"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    ).returncode:
        raise ValueError("网站专用 tunnel.yml 的 ingress 配置无效")
    return [command, "--no-autoupdate", "--metrics", "127.0.0.1:21242", "--config", config, "tunnel", "run"]


def unit_command(args):
    # The ':' prefix disables environment substitution. A literal percent
    # still needs escaping because systemd expands its unit specifiers.
    return " ".join(json.dumps(str(arg).replace("%", "%%"), ensure_ascii=False) for arg in args)


def service_unit(description, dependencies, arguments):
    return (
        f"{MANAGED_UNIT}[Unit]\nDescription={description}\n{dependencies}"
        f"\n[Service]\nExecStart=:{unit_command(arguments)}\nRestart=on-failure\nRestartSec=5\n"
        "\n[Install]\nWantedBy=default.target\n"
    )


def install_units(units):
    config = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    directory = config / "systemd/user"
    directory.mkdir(parents=True, exist_ok=True)
    lock = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    installed = []
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        pending = service_definitions()
        needs_reload = False
        for name, contents in units.items():
            if pending.get(name, {}).get("LoadState") == "loaded":
                continue
            needs_reload = True
            destination = directory / name
            with tempfile.NamedTemporaryFile(
                dir=directory, prefix=".airi-docs-", mode="w", encoding="utf-8"
            ) as draft:
                draft.write(contents)
                draft.flush()
                try:
                    # Do not replace a unit installed by a concurrent publisher
                    # or a locally managed unit the manager has yet to load.
                    os.link(draft.name, destination)
                except FileExistsError:
                    continue
                installed.append(destination)
        if needs_reload:
            subprocess.run(["systemctl", "--user", "daemon-reload"], check=True)
        loaded = service_definitions()
        for service in units:
            if loaded.get(service, {}).get("LoadState") != "loaded":
                raise ValueError(f"无法加载网站用户服务 {service}")
    except BaseException:
        for file in installed:
            file.unlink(missing_ok=True)
        if installed:
            subprocess.run(["systemctl", "--user", "daemon-reload"], check=False)
        raise
    finally:
        os.close(lock)


def prepare_website_host(root, access):
    if root.exists() and (not root.is_dir() or root.stat().st_uid != os.getuid()):
        raise ValueError("网站发布目录必须属于当前用户")
    definitions = service_definitions()
    states = {name: values.get("LoadState") for name, values in definitions.items()}
    for service in SERVICES:
        if states.get(service) not in ("loaded", "not-found"):
            raise ValueError(f"无法加载网站用户服务 {service}")
    units = {}
    runtime = root / ".origin-python"
    python = runtime / "bin/python"
    if states[TUNNEL] == "not-found":
        units[TUNNEL] = service_unit(
            "Airi private docs tunnel",
            f"After=network-online.target {ORIGIN}\nWants=network-online.target\n",
            tunnel_command(),
        )
    if states[ORIGIN] == "not-found":
        units[ORIGIN] = service_unit(
            "Airi private docs origin",
            "After=network.target\n",
            [
                python,
                "-I",
                "-B",
                root / "private_docs_server.py",
                "serve",
                "--root",
                root / "current",
                "--access",
                access,
            ],
        )
    if not root.exists():
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        if root.stat().st_uid != os.getuid():
            raise ValueError("网站发布目录必须属于当前用户")
    if ORIGIN in units:
        ensure_origin_runtime(runtime)
    elif not python.is_file():
        fragment = definitions[ORIGIN].get("FragmentPath")
        if fragment:
            try:
                source = Path(fragment).read_text()
            except FileNotFoundError:
                source = ""
            if source.startswith(MANAGED_UNIT) and f"\nExecStart=:{unit_command([python])} " in source:
                ensure_origin_runtime(runtime)
    if units:
        install_units(units)
    print("[website] desktop private-origin host prepared", flush=True)
