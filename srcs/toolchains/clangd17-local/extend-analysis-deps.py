"""Extend a verified base SDK using the same source/CMake producers.

Build tools have their own prefix: their runtime files are not C++ reader
inputs. No previous library is rebuilt merely to add a missing dependency.
"""

import hashlib
import json
import os
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(sys.argv[1]).resolve()
BASE = ROOT / ".cache/toolchains/analysis-deps-local"
CORE = ROOT / "srcs/toolchains/clangd17-local/build-analysis-deps.py"
CORE_SHA = "f5af55816f52f9d62554fc093b7e0aaebf1a161b05111d630d635ca2d243e9c1"
content = CORE.read_bytes()
if hashlib.sha256(content).hexdigest() != CORE_SHA:
    raise ValueError("unreviewed native dependency producer module")
scope = {"__name__": "native_dependency_producers"}
exec(compile(content, str(CORE), "exec"), scope)
sha, run, prepare, cmake = (scope[name] for name in ("sha", "run", "prepare", "cmake"))
environment = scope["environment"]
PREFIX = scope["PREFIX"]
TOOLS = BASE / "build-tools"
PINS = scope["source_pins"]("extra")
report = scope["report"]
report["producerModule"] = {"file": str(CORE), "sha256": CORE_SHA}


def autoconf_component(name, prefix, options=()):
    build = BASE / "build" / name
    build.mkdir(parents=True, exist_ok=True)
    run(
        "configure-" + name,
        [
            "bash",
            sources[name] / "configure",
            "--prefix=" + str(prefix),
            "--libdir=" + str(prefix / "lib"),
            *options,
        ],
        build,
    )
    run("build-" + name, ["/usr/bin/make", "-j" + str(scope["JOBS"])], build)
    run("install-" + name, ["/usr/bin/make", "install"], build)


try:
    base_file = BASE / "build-report.json"
    base_bytes = base_file.read_bytes()
    base = json.loads(base_bytes)
    if base.get("status") != "native-cmake-dependencies-source-rebuilt" or base.get("prefix") != str(PREFIX):
        raise ValueError("complete local base SDK required")
    # Consume the base producer's manifest, not a scan of an arbitrary prefix.
    for entry in base["outputs"]:
        file = PREFIX / entry["file"]
        if (
            not file.is_relative_to(PREFIX)
            or file.parent.resolve() != file.parent
            or sha(file) != entry["sha256"]
        ):
            raise ValueError("base SDK output changed: " + str(file))
    report["baseManifest"] = {"file": str(base_file), "sha256": hashlib.sha256(base_bytes).hexdigest()}
    sources = scope["sources"] = {name: prepare(name, *pin) for name, pin in PINS.items()}
    TOOLS.mkdir(exist_ok=True)
    perl = BASE / "perl-sdk/bin/perl"
    if sha(perl) != base["perl"]["sha256"]:
        raise ValueError("source-built Perl SDK changed")
    environment.update(
        PATH=str(TOOLS / "bin") + os.pathsep + str(perl.parent) + os.pathsep + environment["PATH"],
        CFLAGS="-O2 -fPIC -std=gnu11",
        CXXFLAGS="-O2 -fPIC -std=gnu++14 -include cstdint",
    )
    for name in ("m4", "autoconf", "automake", "libtool", "nasm"):
        autoconf_component(name, TOOLS)
    report["buildTools"] = [
        {
            "command": str(TOOLS / "bin" / name),
            "sha256": sha(TOOLS / "bin" / name),
            "version": subprocess.check_output(
                [TOOLS / "bin" / name, "--version"], env=environment, text=True
            ).splitlines()[0],
        }
        for name in ("m4", "autoconf", "automake", "libtoolize", "nasm")
    ]
    run("bootstrap-isal", ["bash", "autogen.sh"], sources["isal"])
    autoconf_component("isal", PREFIX)
    run("bootstrap-gperftools", ["bash", "autogen.sh"], sources["gperftools"])
    autoconf_component("gperftools", PREFIX)
    cmake("gtest", ["-DBUILD_GMOCK=ON", "-DINSTALL_GTEST=ON"])
    cmake("cpptoml", ["-DENABLE_INTEGRATION_TESTS=OFF", "-DCMAKE_CXX_FLAGS=-include cstdint -include limits"])
    cmake(
        "prometheus",
        [
            "-DENABLE_PULL=OFF",
            "-DENABLE_PUSH=OFF",
            "-DENABLE_TESTING=OFF",
            "-DUSE_THIRDPARTY_LIBRARIES=OFF",
            "-DCMAKE_CXX_FLAGS=-include cstdint -include limits",
        ],
    )
    report["outputs"] = [
        {"file": str(file.relative_to(PREFIX)), "sha256": sha(file), "bytes": file.stat().st_size}
        for file in sorted(PREFIX.rglob("*"))
        if file.is_file() and not file.is_symlink()
    ]
    report["status"] = "native-project-extra-dependencies-source-rebuilt"
except BaseException as error:
    report.update(status="failed", error=str(error))
    raise
finally:
    (BASE / "extra-report.json").write_text(json.dumps(report, indent=2) + "\n")
