"""Rebuild the pinned Go SDK/service pair from original source, not remote tools."""

import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tarfile
import time

ROOT = pathlib.Path(sys.argv[1]).resolve()
JOBS = int(sys.argv[2])
BASE = ROOT / ".cache/toolchains/go1234-local"
SOURCE = BASE / "go"
ARCHIVE = ROOT / ".cache/native-sources/go1.23.4.src.tar.gz"
SOURCE_SHA = "ad345ac421e90814293a9699cca19dd5238251c3f687980bbcae28495b263531"
report = {"version": 1, "accepted": False, "published": False, "phases": [], "sourceSha256": SOURCE_SHA}
BASE.mkdir(parents=True, exist_ok=True)


def sha(file):
    with open(file, "rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


# The bootstrap's own scheduler sees this same CPU budget, including descendants.
if hasattr(os, "sched_setaffinity"):
    os.sched_setaffinity(0, sorted(os.sched_getaffinity(0))[:JOBS])
env = {
    **os.environ,
    "GOTOOLCHAIN": "local",
    "GOENV": "off",
    "GOWORK": "off",
    "GOMAXPROCS": str(JOBS),
    "GOFLAGS": "-p=" + str(JOBS),
    "GOCACHE": str(BASE / "compile-cache"),
    "GOPATH": str(ROOT / ".cache/native-sources/gopath"),
    "GOMODCACHE": str(ROOT / ".cache/native-sources/gomod"),
    "GOBIN": str(BASE / "bin"),
    "GOPROXY": os.environ.get("GOPROXY") or "https://goproxy.cn|https://proxy.golang.org|direct",
    "GOSUMDB": "sum.golang.org",
}
env.pop("GOROOT", None)


def run(label, args, cwd=BASE):
    print("[go-source] " + label, flush=True)
    began = time.monotonic()
    subprocess.run([str(a) for a in args], env=env, cwd=cwd, check=True)
    report["phases"].append(
        {
            "phase": label,
            "argv": [str(a) for a in args],
            "elapsedMs": round((time.monotonic() - began) * 1000),
        }
    )


try:
    if sha(ARCHIVE) != SOURCE_SHA:
        raise ValueError("original Go source differs from official source digest")
    SOURCE.mkdir(exist_ok=True)
    if SOURCE.resolve() != SOURCE:
        raise ValueError("redirected Go source")
    with tarfile.open(ARCHIVE) as original:
        for entry in original:
            parts = pathlib.PurePosixPath(entry.name).parts
            if not parts or parts[0] != "go" or ".." in parts or entry.issym() or entry.islnk():
                raise ValueError("unsafe original Go source")
            if not entry.isfile():
                continue
            target = SOURCE.joinpath(*parts[1:])
            if target.is_symlink() or target.parent.resolve() != target.parent:
                raise ValueError("redirected local Go source")
            content = original.extractfile(entry).read()
            if not target.is_file() or sha(target) != hashlib.sha256(content).hexdigest():
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(content)
                target.chmod(entry.mode & 0o777)
    bootstrap = pathlib.Path(shutil.which("go")).resolve()
    env["GOROOT_BOOTSTRAP"] = subprocess.check_output(
        [bootstrap, "env", "GOROOT"], env=env, text=True
    ).strip()
    report["bootstrap"] = {
        "file": str(bootstrap),
        "sha256": sha(bootstrap),
        "version": subprocess.check_output([bootstrap, "version"], env=env, text=True).strip(),
    }
    run("build-go-sdk", ["bash", "make.bash"], SOURCE / "src")
    go = SOURCE / "bin/go"
    version = subprocess.check_output([go, "version"], env=env, text=True).strip()
    if not version.startswith("go version go1.23.4 "):
        raise ValueError("wrong rebuilt Go SDK: " + version)
    env["PATH"] = str(SOURCE / "bin") + os.pathsep + env["PATH"]
    env["GOROOT"] = str(SOURCE)
    run("build-gopls", [go, "install", "golang.org/x/tools/gopls@v0.17.1"])
    gopls = BASE / "bin/gopls"
    service_version = subprocess.check_output([gopls, "version"], env=env, text=True).strip()
    if "v0.17.1" not in service_version:
        raise ValueError("wrong rebuilt Go service: " + service_version)
    report.update(
        status="go-sdk-and-service-source-rebuilt",
        sdkRoot=str(SOURCE),
        go={"command": str(go), "version": version, "sha256": sha(go)},
        server={"command": str(gopls), "version": service_version, "sha256": sha(gopls)},
        modules=subprocess.check_output([go, "version", "-m", gopls], env=env, text=True),
        environment={key: env[key] for key in ("GOROOT", "GOTOOLCHAIN", "GOMAXPROCS", "GOFLAGS")},
    )
except BaseException as error:
    report.update(status="failed", error=str(error))
    raise
finally:
    (BASE / "build-report.json").write_text(json.dumps(report, indent=2) + "\n")
