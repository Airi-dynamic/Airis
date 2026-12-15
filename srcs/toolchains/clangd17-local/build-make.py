"""Reproduce the exact GNU Make version used by the audited native adapter."""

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
BASE = ROOT / ".cache/toolchains/make41-local"
SOURCE = BASE / "source"
BUILD = BASE / "build"
ARCHIVE = ROOT / ".cache/native-sources/make-4.1-original.tar.gz"
SOURCE_SHA = "9fc7a9783d3d2ea002aa1348f851875a2636116c433677453cc1d1acc3fc4d55"
report = {
    "version": 1,
    "accepted": False,
    "published": False,
    "phases": [],
    "source": "https://ftp.gnu.org/gnu/make/make-4.1.tar.gz",
    "sourceSha256": SOURCE_SHA,
}
BASE.mkdir(parents=True, exist_ok=True)


def sha(file):
    with open(file, "rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def run(label, args, cwd=BUILD, **options):
    print("[make-source] " + label, flush=True)
    began = time.monotonic()
    result = subprocess.run([str(a) for a in args], cwd=cwd, env=environment, check=True, **options)
    report["phases"].append(
        {
            "phase": label,
            "argv": [str(a) for a in args],
            "elapsedMs": round((time.monotonic() - began) * 1000),
        }
    )
    return result


environment = {
    **os.environ,
    "LC_ALL": "C",
    "MAKEFLAGS": "",
    "CC": shutil.which("gcc"),
    # The bundled old glob uses glibc-private spellings; map these
    # to the public equivalents without changing upstream sources.
    "CFLAGS": "-O2 -std=gnu11 -D__alloca=alloca -D__stat=stat",
}
if hasattr(os, "sched_setaffinity"):
    os.sched_setaffinity(0, sorted(os.sched_getaffinity(0))[:JOBS])
try:
    if sha(ARCHIVE) != SOURCE_SHA:
        raise ValueError("original GNU Make source digest mismatch")
    expected = {}
    with tarfile.open(ARCHIVE) as original:
        for entry in original:
            parts = pathlib.PurePosixPath(entry.name).parts
            if not parts or parts[0] != "make-4.1" or ".." in parts or entry.issym() or entry.islnk():
                raise ValueError("unsafe original GNU Make source")
            if not entry.isfile():
                continue
            target = SOURCE.joinpath(*parts[1:])
            if target.is_symlink() or target.parent.resolve() != target.parent:
                raise ValueError("redirected GNU Make source")
            content = original.extractfile(entry).read()
            expected[target] = hashlib.sha256(content).hexdigest()
            if target.exists():
                if sha(target) != expected[target]:
                    raise ValueError("existing GNU Make source changed: " + str(target))
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(content)
                target.chmod(entry.mode & 0o777)
            # Release configure/Makefile.in are original archive inputs. Keep
            # their release ordering so Make does not regenerate them merely
            # because extraction assigned each member a new wall-clock time.
            os.utime(target, (entry.mtime, entry.mtime))
    BUILD.mkdir(exist_ok=True)
    if BUILD.resolve() != BUILD:
        raise ValueError("redirected GNU Make build")
    run("configure", ["bash", SOURCE / "configure", "--disable-nls", "--without-guile"])
    run("build", ["/usr/bin/make", "-j" + str(JOBS)])
    binary = BUILD / "make"
    version = run(
        "verify-version", [binary, "--version"], capture_output=True, text=True
    ).stdout.splitlines()[0]
    if version != "GNU Make 4.1":
        raise ValueError("rebuilt GNU Make has the wrong version")
    dry = run(
        "verify-rule",
        [binary, "-f", "-", "-n"],
        input="all:\n\t@echo original-source-make\n",
        capture_output=True,
        text=True,
    )
    if dry.stdout.strip() != "echo original-source-make":
        raise ValueError("rebuilt GNU Make did not preserve rule semantics")
    for file, digest in expected.items():
        if sha(file) != digest:
            raise ValueError("GNU Make original source changed during build: " + str(file))
    report.update(
        status="gnu-make-source-rebuilt",
        command=str(binary),
        sha256=sha(binary),
        toolVersion=version,
        compiler={"command": environment["CC"], "sha256": sha(environment["CC"])},
        cflags=environment["CFLAGS"],
    )
except BaseException as error:
    report.update(status="failed", error=str(error))
    raise
finally:
    (BASE / "build-report.json").write_text(json.dumps(report, indent=2) + "\n")
