"""Rebuild the locked installed-header input from original source archives.

No installed header, remote generated object, cache receipt or executable is
imported. Every final byte must match the existing versioned compiler manifest.
The Node entry owns the producer lock, host memory lease and child group.
"""

import hashlib
import json
import pathlib
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time

WORKSPACE = pathlib.Path(sys.argv[1]).resolve()
JOBS = int(sys.argv[2])
BASE = WORKSPACE / ".cache/toolchains/native-inputs"
ARCHIVES = WORKSPACE / ".cache/native-sources"
CATALOGUE = json.loads((WORKSPACE / "config/native-sdk-sources.json").read_bytes())
INSTALLATION = CATALOGUE["installation"]
HEADERS = INSTALLATION["installedHeaders"]
MANIFEST = (WORKSPACE / HEADERS["path"]).resolve()
if not MANIFEST.is_relative_to(WORKSPACE / "assets/symbol-dependencies"):
    raise ValueError("invalid installed-header manifest")
SOURCES = {name: CATALOGUE["sources"][name] for name in CATALOGUE["groups"]["headers"]}
report = {"version": 1, "accepted": False, "published": False, "sources": {}, "phases": []}
BASE.mkdir(parents=True, exist_ok=True)
report["tools"] = {
    name: {
        "file": str(pathlib.Path(shutil.which(name)).resolve()),
        "sha256": hashlib.sha256(pathlib.Path(shutil.which(name)).read_bytes()).hexdigest(),
    }
    for name in ("cmake", "ninja", "c++", "cc", "python3")
}


def sha(file):
    with open(file, "rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def run(label, args):
    print("[native-inputs] " + label, flush=True)
    began = time.monotonic()
    subprocess.run([str(a) for a in args], check=True, cwd=BASE)
    report["phases"].append(
        {
            "phase": label,
            "argv": [str(a) for a in args],
            "elapsedMs": round((time.monotonic() - began) * 1000),
        }
    )


def prepare(name, archive_name, expected):
    archive = ARCHIVES / archive_name
    if archive.resolve().parent != ARCHIVES or pathlib.Path(name).name != name or name in ("", ".", ".."):
        raise ValueError("invalid native input path")
    if sha(archive) != expected:
        raise ValueError("original source archive differs: " + archive_name)
    root = BASE / "sources" / name
    root.mkdir(parents=True, exist_ok=True)
    if root.resolve() != root:
        raise ValueError("redirected source directory")
    count = size = 0
    # Re-observe original bytes even on resume; a mutable stamp cannot certify
    # edited CMake/compiler source. Only verified source files are repaired.
    with tarfile.open(archive) as original:
        prefix = None
        for entry in original:
            parts = pathlib.PurePosixPath(entry.name).parts
            if not parts or ".." in parts or parts[0] == "/":
                raise ValueError("unsafe original source path")
            prefix = prefix or parts[0]
            if parts[0] != prefix or entry.issym() or entry.islnk():
                raise ValueError("redirected original source")
            if not entry.isfile():
                continue
            file = root.joinpath(*parts[1:])
            if file.is_symlink() or file.parent.resolve() != file.parent:
                raise ValueError("redirected local source")
            content = original.extractfile(entry).read()
            if not file.is_file() or sha(file) != hashlib.sha256(content).hexdigest():
                file.parent.mkdir(parents=True, exist_ok=True)
                if file.parent.resolve() != file.parent:
                    raise ValueError("redirected source parent")
                file.write_bytes(content)
                file.chmod(entry.mode & 0o777)
            count += 1
            size += len(content)
    report["sources"][name] = {"archive": str(archive), "sha256": expected, "files": count, "bytes": size}
    return root


try:
    if sha(MANIFEST) != HEADERS["sha256"]:
        raise ValueError("locked installed-header manifest differs")
    records = json.loads(MANIFEST.read_text())["files"]
    src = {name: prepare(name, spec["name"], spec["sha256"]) for name, spec in SOURCES.items()}
    build = BASE / "build"
    build.mkdir(exist_ok=True)
    run(
        "configure-protoc",
        [
            "cmake",
            "-S",
            src["protobuf"] / "cmake",
            "-B",
            build / "protobuf",
            "-G",
            "Ninja",
            "-DCMAKE_BUILD_TYPE=Release",
            "-DCMAKE_CXX_STANDARD=14",
            "-DCMAKE_CXX_FLAGS=-include cstdint",
            "-DCMAKE_CXX_FLAGS_RELEASE=-O2 -DNDEBUG",
            "-Dprotobuf_BUILD_TESTS=OFF",
            "-Dprotobuf_BUILD_EXAMPLES=OFF",
            "-Dprotobuf_WITH_ZLIB=OFF",
        ],
    )
    run("compile-protoc", ["cmake", "--build", build / "protobuf", "--parallel", JOBS, "--target", "protoc"])
    protoc = build / "protobuf/protoc"
    version = subprocess.check_output([protoc, "--version"], text=True).strip()
    if version != "libprotoc 3.6.1":
        raise ValueError("wrong locally rebuilt protoc")
    report["protoc"] = {"file": str(protoc), "sha256": sha(protoc), "version": version}
    generated = build / "proto"
    generated.mkdir(exist_ok=True)
    for name in ("brpc", "braft"):
        root = src[name] / "src"
        run(
            "generate-" + name,
            [
                protoc,
                "-I" + str(root),
                "-I" + str(src["protobuf"] / "src"),
                "--cpp_out=" + str(generated),
                *sorted(root.rglob("*.proto")),
            ],
        )
    proto_root = src["protobuf"] / "src"
    for row in records:
        relative = row["file"].removeprefix(".toolchain/include/")
        if relative.startswith("google/protobuf/") and relative.endswith(".pb.h"):
            export = "LIBPROTOC_EXPORT" if "/compiler/" in relative else "LIBPROTOBUF_EXPORT"
            run(
                "generate-" + relative,
                [
                    protoc,
                    "-I" + str(proto_root),
                    "--cpp_out=dllexport_decl=" + export + ":" + str(generated),
                    proto_root / (relative[:-5] + ".proto"),
                ],
            )
    run(
        "configure-gflags",
        [
            "cmake",
            "-S",
            src["gflags"],
            "-B",
            build / "gflags",
            "-DGFLAGS_NAMESPACE=google;gflags",
            "-DGFLAGS_BUILD_TESTING=OFF",
        ],
    )
    # This is the logical install prefix in the locked compiler input,
    # passed only to configure. No install or write to that old path occurs.
    run(
        "configure-mariadb",
        [
            "cmake",
            "-S",
            src["mariadb"],
            "-B",
            build / "mariadb",
            "-DCMAKE_INSTALL_PREFIX=" + INSTALLATION["connectorInstallPrefix"],
            "-DWITH_SSL=OFF",
            "-DWITH_CURL=OFF",
            "-DWITH_UNIT_TESTS=OFF",
        ],
    )
    brpc_config = build / "brpc-config.cmake"
    brpc_config.write_text(
        'set(WITH_GLOG_VAL 1)\nset(BRPC_WITH_GLOG 1)\nconfigure_file("'
        + str(src["brpc"] / "config.h.in")
        + '" "'
        + str(build / "butil/config.h")
        + '" @ONLY)\n'
    )
    run("configure-brpc-header", ["cmake", "-P", brpc_config])
    stage = pathlib.Path(tempfile.mkdtemp(prefix="include-", dir=BASE))
    source_roots = [src[name] / "src" for name in ("brpc", "braft", "protobuf", "gperftools")]
    generated_count = size = 0
    for row in records:
        relative = row["file"].removeprefix(".toolchain/include/")
        if relative.startswith("/") or ".." in pathlib.PurePosixPath(relative).parts:
            raise ValueError("unsafe locked header path")
        if relative.endswith(".pb.h"):
            choices = [generated / relative]  # Never copy upstream's pre-generated header.
            generated_count += 1
        elif relative.startswith("gflags/"):
            choices = [build / "gflags/include" / relative]
            generated_count += 1
        elif relative == "butil/config.h":
            choices = [build / relative]
            generated_count += 1
        elif relative.startswith("mariadb/"):
            local = relative.removeprefix("mariadb/")
            choices = [src["mariadb"] / "include" / local, build / "mariadb/include" / local]
            generated_count += int(local == "mariadb_version.h")
        else:
            choices = [root / relative for root in source_roots]
        original = next((p for p in choices if p.is_file() and sha(p) == row["sha256"]), None)
        if original is None:
            raise ValueError("rebuilt header differs from locked input: " + relative)
        target = stage / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(original, target)
        size += target.stat().st_size
    destination = BASE / ("include-" + sha(MANIFEST)[:16])
    if destination.exists():
        if destination.is_symlink() or any(p.is_symlink() for p in destination.rglob("*")):
            raise ValueError("redirected rebuilt header generation")
        actual = {str(p.relative_to(destination)) for p in destination.rglob("*") if p.is_file()}
        expected = {r["file"].removeprefix(".toolchain/include/") for r in records}
        if actual != expected or any(
            sha(destination / r["file"].removeprefix(".toolchain/include/")) != r["sha256"] for r in records
        ):
            raise ValueError("existing rebuilt header generation differs")
        shutil.rmtree(stage)
    else:
        stage.rename(destination)
    report.update(
        status="headers-rebuilt-verified",
        directory=str(destination),
        files=len(records),
        bytes=size,
        generated=generated_count,
        manifestSha256=sha(MANIFEST),
    )
except BaseException as error:
    report.update(status="failed", error=str(error))
    raise
finally:
    if "stage" in locals() and stage.exists():
        shutil.rmtree(stage)
    (BASE / "headers-report.json").write_text(json.dumps(report, indent=2) + "\n")
