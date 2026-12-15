"""Build actual libraries required by the frozen project's native CMake model.

Original project versions, no empty archive substitutes or old install copies.
The prefix is local; neither system directories nor project sources are edited.
"""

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
BASE = ROOT / ".cache/toolchains/analysis-deps-local"
PREFIX = BASE / "prefix"
INPUTS = ROOT / ".cache/native-sources"
CATALOGUE_BYTES = (ROOT / "config/native-sdk-sources.json").read_bytes()
CATALOGUE = json.loads(CATALOGUE_BYTES)


def source_pins(group):
    pins = {}
    for name in CATALOGUE["groups"][group]:
        entry = CATALOGUE["sources"][name]
        for component in (name, entry["name"]):
            if not component or component in (".", "..") or pathlib.Path(component).name != component:
                raise ValueError("invalid dependency name")
        pins[name] = (entry["name"], entry["sha256"])
    return pins


SOURCES = source_pins("base")
report = {
    "version": 1,
    "catalogueSha256": hashlib.sha256(CATALOGUE_BYTES).hexdigest(),
    "accepted": False,
    "published": False,
    "sources": {},
    "phases": [],
    "prefix": str(PREFIX),
}
BASE.mkdir(parents=True, exist_ok=True)
PREFIX.mkdir(exist_ok=True)
if hasattr(os, "sched_setaffinity"):
    os.sched_setaffinity(0, sorted(os.sched_getaffinity(0))[:JOBS])
environment = {
    **os.environ,
    "LC_ALL": "C",
    "MAKEFLAGS": "",
    "CC": shutil.which("gcc"),
    "CXX": shutil.which("g++"),
    "PKG_CONFIG_PATH": str(PREFIX / "lib/pkgconfig"),
    "LIBRARY_PATH": str(PREFIX / "lib") + os.pathsep + str(PREFIX / "lib64"),
    "PATH": str(PREFIX / "bin") + os.pathsep + os.environ["PATH"],
}


def sha(file):
    with open(file, "rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def run(label, args, cwd=BASE):
    print("[analysis-deps] " + label, flush=True)
    began = time.monotonic()
    subprocess.run([str(a) for a in args], check=True, cwd=cwd, env=environment)
    report["phases"].append(
        {
            "phase": label,
            "argv": [str(a) for a in args],
            "elapsedMs": round((time.monotonic() - began) * 1000),
        }
    )


def prepare(name, archive_name, digest):
    archive = INPUTS / archive_name
    if sha(archive) != digest:
        raise ValueError("original dependency source digest differs: " + name)
    source = BASE / "sources" / name
    source.mkdir(parents=True, exist_ok=True)
    if source.resolve() != source:
        raise ValueError("redirected native dependency source")
    with tarfile.open(archive) as original:
        prefix = None
        for entry in original:
            parts = pathlib.PurePosixPath(entry.name).parts
            if not parts or ".." in parts or parts[0] == "/" or entry.issym() or entry.islnk():
                raise ValueError("unsafe original native dependency")
            prefix = prefix or parts[0]
            if parts[0] != prefix:
                raise ValueError("original dependency has several roots")
            if not entry.isfile():
                continue
            target = source.joinpath(*parts[1:])
            if target.is_symlink() or target.parent.resolve() != target.parent:
                raise ValueError("redirected native dependency source member")
            content = original.extractfile(entry).read()
            if not target.is_file() or sha(target) != hashlib.sha256(content).hexdigest():
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(content)
                target.chmod(entry.mode & 0o777)
            os.utime(target, (entry.mtime, entry.mtime))
    report["sources"][name] = {"archive": str(archive), "sha256": digest}
    return source


def cmake(name, options=(), source=None):
    build = BASE / "build" / name
    run(
        "configure-" + name,
        [
            "cmake",
            "-S",
            source or sources[name],
            "-B",
            build,
            "-G",
            "Ninja",
            "-UProtobuf_*",
            "-UPROTOBUF_*",
            "-DCMAKE_BUILD_TYPE=Release",
            "-DCMAKE_CXX_FLAGS=-include cstdint",
            "-DCMAKE_CXX_FLAGS_RELEASE=-O2 -DNDEBUG",
            "-DCMAKE_POSITION_INDEPENDENT_CODE=ON",
            "-DCMAKE_INSTALL_LIBDIR=lib",
            "-DCMAKE_INSTALL_PREFIX=" + str(PREFIX),
            "-DCMAKE_PREFIX_PATH=" + str(PREFIX),
            *options,
        ],
    )
    run("build-" + name, ["cmake", "--build", build, "--parallel", JOBS])
    run("install-" + name, ["cmake", "--install", build])


def main():
    global sources
    try:
        sources = {name: prepare(name, *spec) for name, spec in SOURCES.items()}
        # The container interpreter lacks OpenSSL's required core Perl modules.
        # Rebuild a complete source SDK rather than importing a remote runtime.
        perl_prefix = BASE / "perl-sdk"
        run(
            "configure-perl",
            [
                "bash",
                "Configure",
                "-des",
                "-Dprefix=" + str(perl_prefix),
                "-Dcc=" + environment["CC"],
                "-Doptimize=-O2",
                "-Dman1dir=none",
                "-Dman3dir=none",
            ],
            sources["perl"],
        )
        run("build-perl", ["/usr/bin/make", "-j" + str(JOBS)], sources["perl"])
        run("install-perl", ["/usr/bin/make", "install"], sources["perl"])
        environment["PATH"] = str(perl_prefix / "bin") + os.pathsep + environment["PATH"]
        report["perl"] = {"command": str(perl_prefix / "bin/perl"), "sha256": sha(perl_prefix / "bin/perl")}
        cmake("zlib", ["-DZLIB_BUILD_EXAMPLES=OFF"])
        ssl_build = BASE / "build/openssl"
        ssl_build.mkdir(parents=True, exist_ok=True)
        run(
            "configure-openssl",
            [
                "perl",
                sources["openssl"] / "Configure",
                "linux-x86_64",
                "no-shared",
                "no-tests",
                "--prefix=" + str(PREFIX),
                "--openssldir=" + str(PREFIX / "ssl"),
            ],
            ssl_build,
        )
        run("build-openssl", ["/usr/bin/make", "-j" + str(JOBS)], ssl_build)
        run("install-openssl", ["/usr/bin/make", "install_sw"], ssl_build)
        uuid_build = BASE / "build/uuid"
        uuid_build.mkdir(parents=True, exist_ok=True)
        run(
            "configure-uuid",
            [
                "bash",
                sources["uuid"] / "configure",
                "--disable-all-programs",
                "--enable-libuuid",
                "--disable-bash-completion",
                "--disable-nls",
                "--without-python",
                "--prefix=" + str(PREFIX),
                "--libdir=" + str(PREFIX / "lib"),
            ],
            uuid_build,
        )
        run("build-uuid", ["/usr/bin/make", "-j" + str(JOBS)], uuid_build)
        run("install-uuid", ["/usr/bin/make", "install"], uuid_build)
        cmake(
            "gflags",
            [
                "-DGFLAGS_NAMESPACE=google;gflags",
                "-DGFLAGS_BUILD_TESTING=OFF",
                "-DREGISTER_INSTALL_PREFIX=OFF",
            ],
        )
        cmake("glog", ["-DBUILD_TESTING=OFF", "-DBUILD_SHARED_LIBS=OFF", "-DWITH_GFLAGS=ON"])
        # The generator bootstrap intentionally omitted zlib/PIC. Build the actual
        # project library independently, including its genuine gzip implementation.
        # Retire only old bootstrap outputs declared by that producer's manifest.
        old_manifest = ROOT / ".cache/toolchains/native-inputs/build/protobuf/install_manifest.txt"
        if old_manifest.is_file():
            parents = set()
            for name in old_manifest.read_text().splitlines():
                file = pathlib.Path(name)
                if file.is_relative_to(PREFIX / "lib64") and file.is_file():
                    if file.parent.resolve() != file.parent:
                        raise ValueError("redirected retired protobuf output")
                    file.unlink()
                    parents.update(
                        parent for parent in file.parents if parent.is_relative_to(PREFIX / "lib64")
                    )
            for directory in sorted(parents, key=lambda item: len(item.parts), reverse=True):
                try:
                    directory.rmdir()
                except OSError:
                    pass
        cmake(
            "protobuf",
            [
                "-Dprotobuf_BUILD_TESTS=OFF",
                "-Dprotobuf_BUILD_EXAMPLES=OFF",
                "-Dprotobuf_WITH_ZLIB=ON",
                "-DCMAKE_CXX_STANDARD=14",
                "-DZLIB_ROOT=" + str(PREFIX),
            ],
            sources["protobuf"] / "cmake",
        )
        cmake("snappy", ["-DSNAPPY_BUILD_TESTS=OFF", "-DSNAPPY_BUILD_BENCHMARKS=OFF"])
        cmake("leveldb", ["-DLEVELDB_BUILD_TESTS=OFF", "-DLEVELDB_BUILD_BENCHMARKS=OFF"])
        cmake(
            "rocksdb",
            [
                "-DWITH_TESTS=OFF",
                "-DWITH_TOOLS=OFF",
                "-DWITH_BENCHMARK_TOOLS=OFF",
                "-DPORTABLE=ON",
                "-DWITH_SNAPPY=ON",
                "-DWITH_GFLAGS=ON",
                "-DFAIL_ON_WARNINGS=OFF",
            ],
        )
        cmake("fmt", ["-DFMT_TEST=OFF", "-DFMT_DOC=OFF"])
        cmake(
            "brpc",
            [
                "-DWITH_GLOG=ON",
                # Upstream defines __STRICT_ANSI__; select the matching actual
                # language mode instead of mixing it with GNU C++11 builtins.
                "-DCMAKE_CXX_EXTENSIONS=OFF",
                "-DBUILD_BRPC_TOOLS=OFF",
                "-DBUILD_UNIT_TESTS=OFF",
                "-DDOWNLOAD_GTEST=OFF",
                "-DWITH_DEBUG_SYMBOLS=OFF",
                "-DOPENSSL_ROOT_DIR=" + str(PREFIX),
                # Supply real static dependencies at the tail without editing upstream.
                "-DCMAKE_CXX_STANDARD_LIBRARIES="
                + str(PREFIX / "lib/libgflags.a")
                + " "
                + str(PREFIX / "lib/libsnappy.a"),
            ],
        )
        braft_patch = ROOT / "srcs/toolchains/clangd17-local/braft-glog-build.patch"
        if sha(braft_patch) != "8767d0ce7b67d10084d3fdfec0b4901b8e3f2b36e976fa3bd8b8ecda6160f0a2":
            raise ValueError("unreviewed braft glog build patch")
        run(
            "check-braft-glog-patch",
            ["git", "apply", "--unidiff-zero", "--check", braft_patch],
            sources["braft"],
        )
        run("apply-braft-glog-patch", ["git", "apply", "--unidiff-zero", braft_patch], sources["braft"])
        report["patches"] = [
            {
                "file": str(braft_patch),
                "sha256": sha(braft_patch),
                "effect": "Keep native noflush only when glog is disabled; no header or consensus changes",
            }
        ]
        cmake(
            "braft",
            [
                "-DBRPC_WITH_GLOG=ON",
                "-DCMAKE_CXX_EXTENSIONS=OFF",
                "-DBUILD_UNIT_TESTS=OFF",
                "-DDOWNLOAD_GTEST=OFF",
                "-DOPENSSL_ROOT_DIR=" + str(PREFIX),
                # Upstream's empty __const__ macro predates modern glibc attributes.
                # Remove that macro after its own flags, preserving the real keyword.
                "-DCMAKE_CXX_FLAGS_RELEASE=-O2 -DNDEBUG -U__const__",
                "-DCMAKE_C_FLAGS_RELEASE=-O2 -DNDEBUG -U__const__",
                "-DCMAKE_CXX_STANDARD_LIBRARIES="
                + str(PREFIX / "lib/libgflags.a")
                + " "
                + str(PREFIX / "lib/libsnappy.a"),
            ],
        )
        run(
            "verify-braft-glog-patch",
            ["git", "apply", "--unidiff-zero", "--reverse", "--check", braft_patch],
            sources["braft"],
        )
        report["outputs"] = [
            {"file": str(file.relative_to(PREFIX)), "sha256": sha(file), "bytes": file.stat().st_size}
            for file in sorted(PREFIX.rglob("*"))
            if file.is_file() and not file.is_symlink()
        ]
        report["status"] = "native-cmake-dependencies-source-rebuilt"
    except BaseException as error:
        report.update(status="failed", error=str(error))
        raise
    finally:
        (BASE / "build-report.json").write_text(json.dumps(report, indent=2) + "\n")


if __name__ == "__main__":
    main()
