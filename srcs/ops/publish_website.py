#!/usr/bin/env python3
"""Install the frozen public projection into the desktop's private static origin.

Releases are complete, immutable directories. The active release is changed
only after all bytes are ready; compiler controls and host secrets stay outside.
"""

import argparse
import base64
import contextlib
import errno
import fcntl
import hashlib
import json
import os
import re
import shutil
import socket
import stat
import subprocess
import sys
import threading
import uuid
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path

from host_config import load_host_config
from publication_manifest import (
    canonical,
    committed_inputs,
    committed_plan,
    immutable_staging_plan,
    relative,
    renderer_reader,
)
from website_host_preparation import SERVICES, prepare_website_host


def website_settings(*, allow_missing_root=False):
    settings = load_host_config().get("website", {})
    if sys.platform != "linux" or settings.get("host") != socket.gethostname():
        raise ValueError("网站发布只在配置过的台式机上可用")
    root = Path(settings["root"]).expanduser().resolve(strict=not allow_missing_root)
    access_path = Path(settings["access"]).expanduser().absolute()
    access = json.loads(access_path.read_text())
    owner = settings.get("ownerEmail")
    if (
        not isinstance(owner, str)
        or not re.fullmatch(r"[^@\s]+@[^@\s]+", owner)
        or access.get("email") != owner
        or not access.get("audience")
        or not access.get("issuer")
    ):
        raise ValueError("网站必须配置管理员专属 Cloudflare Access 身份")
    return access_path, root


def materialize_rows(rows, stage, *, observed=None, record=False, predecessor=None, session=None):
    observed = {} if observed is None else observed
    authenticated, authentication_lock = session[1:] if session else ({}, threading.Lock())

    def content_stamp(info):
        # These are publisher-owned immutable files authenticated by sha256.
        # link/unlink changes ctime on every name of the inode without changing
        # its contents. Keep file identity, size and mtime as the reuse witness.
        if not stat.S_ISREG(info.st_mode):
            return None
        return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns]

    def authenticate(source, expected):
        # Several public names may own one immutable CAS payload.
        # Authenticate that actual source once, sharing its failure as
        # well as success; never certify a different physical path.
        key = (source, expected)
        with authentication_lock:
            future = authenticated.get(key)
            owner = future is None
            if owner:
                future = authenticated[key] = Future()
        if owner:
            try:
                if not source.is_absolute() or source.resolve() != source:
                    raise ValueError("redirected publication source: " + str(source))
                digest = hashlib.sha256()
                with source.open("rb") as body:
                    for chunk in iter(lambda: body.read(1024 * 1024), b""):
                        digest.update(chunk)
                if digest.hexdigest() != expected:
                    raise ValueError("publication bytes changed: " + str(source))
                future.set_result(None)
            except BaseException as error:
                future.set_exception(error)
        future.result()

    def materialize(row):
        name = relative(row["key"])
        destination = stage / name
        known = observed.get(name)
        if known and known["sha256"] == row["sha256"]:
            try:
                info = destination.lstat()
                stamp = content_stamp(info)
                if stamp == known["stat"]:
                    return
            except FileNotFoundError:
                pass
        if known:
            destination.unlink(missing_ok=True)
        destination.parent.mkdir(parents=True, exist_ok=True)
        inherited = False
        if predecessor:
            previous_root, previous_files = predecessor
            previous = previous_files.get(name)
            if previous and previous["sha256"] == row["sha256"]:
                source = previous_root / name
                try:
                    info = source.lstat()
                    stamp = content_stamp(info)
                    if stamp == previous["stat"]:
                        if source.resolve() != source:
                            raise ValueError("redirected publication predecessor: " + str(source))
                        os.link(source, destination)
                        inherited = True
                except FileNotFoundError:
                    pass
                except OSError as error:
                    if error.errno not in (errno.EXDEV, errno.EPERM, errno.EOPNOTSUPP, errno.EMLINK):
                        raise
        if inherited:
            pass
        elif "file" in row:
            source = Path(row["file"])
            # Authenticate immutable compiler CAS before linking it;
            # every public name is owned by the committed receipt.
            authenticate(source, row["sha256"])
            try:
                os.link(source, destination)
            except OSError as error:
                if error.errno not in (errno.EXDEV, errno.EPERM, errno.EOPNOTSUPP, errno.EMLINK):
                    raise
                shutil.copyfile(source, destination)
        else:
            data = base64.b64decode(row["body"], validate=True)
            if hashlib.sha256(data).hexdigest() != row["sha256"]:
                raise ValueError("publication bytes changed: " + name)
            destination.write_bytes(data)
        if record:
            info = destination.lstat()
            observed[name] = {
                "sha256": row["sha256"],
                "stat": content_stamp(info),
            }

    # Bound submitted work too: a complete minimap may own hundreds of
    # thousands of small objects, much larger than an executor queue.
    with (
        contextlib.nullcontext(session[0])
        if session
        else ThreadPoolExecutor(max_workers=min(16, os.cpu_count() or 1))
    ) as pool:
        for offset in range(0, len(rows), 512):
            list(pool.map(materialize, rows[offset : offset + 512]))
    return observed


def private_stage(root, identity):
    return root / ".publication-stages" / str(uuid.UUID(identity))


@contextlib.contextmanager
def stage_registry(root):
    directory = root / ".publication-stages"
    directory.mkdir(exist_ok=True, mode=0o700)
    with (directory / ".registry.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield directory


def stage_process(pid):
    try:
        value = Path(f"/proc/{pid}/stat").read_text()
    except FileNotFoundError:
        return None
    return {
        "pid": pid,
        "start": value[value.rfind(")") + 2 :].split()[19],
        "boot": Path("/proc/sys/kernel/random/boot_id").read_text().strip(),
    }


def stage_record(stage):
    try:
        if stage.is_symlink() or stage.resolve() != stage:
            return None
        marker = stage / "owner.json"
        if marker.resolve() != marker:
            return None
        value = json.loads(marker.read_bytes())
        if not isinstance(value, dict):
            return None
        owner = value.get("owner", {})
        if not isinstance(owner, dict):
            return None
        identity = stage.name.removeprefix(".register-")
        if (
            value.get("schema") == "private-website-stage/1"
            and value.get("id") == identity == str(uuid.UUID(identity))
            and isinstance(owner.get("pid"), int)
            and owner["pid"] > 0
            and isinstance(owner.get("start"), str)
            and isinstance(owner.get("boot"), str)
        ):
            return value
    except (OSError, ValueError):
        pass
    return None


def remove_unlocked_stage(stage):
    # Registration and deletion hold the registry lock. A writer holds this
    # kernel lock until every materialization operation has drained, even when
    # the parent command has already been killed.
    try:
        file = stage / "writer.lock"
        if file.resolve() != file or not stat.S_ISREG(file.lstat().st_mode):
            return False
        with file.open("r+") as writer:
            fcntl.flock(writer, fcntl.LOCK_EX | fcntl.LOCK_NB)
            shutil.rmtree(stage)
    except (FileNotFoundError, BlockingIOError):
        return False
    return True


def discard_stage(root, identity):
    if identity:
        stage = private_stage(root, identity)
        if not stage.exists():
            return
        with stage_registry(root):
            if stage_record(stage) is not None:
                remove_unlocked_stage(stage)


class StageOwner:
    def __init__(self, root, identity, owner_pid=None):
        self.root, self.stage = root, private_stage(root, identity)
        owner = stage_process(owner_pid or os.getpid())
        if owner is None:
            raise RuntimeError("website publication owner exited before staging")
        with stage_registry(root) as directory:
            for candidate in directory.iterdir():
                record = stage_record(candidate) if candidate.is_dir() else None
                if record is None:
                    continue
                try:
                    live = stage_process(record["owner"]["pid"])
                except OSError:
                    continue  # Inaccessible identity is not proof of an orphan.
                if live != record["owner"]:
                    remove_unlocked_stage(candidate)
            registering = None
            if self.stage.exists():
                record = stage_record(self.stage)
                if record is None or record["owner"] != owner:
                    raise ValueError("website stage belongs to another or unknown publication")
                directory = self.stage
            else:
                registering = directory / (".register-" + self.stage.name)
                registering.mkdir(mode=0o700)
                directory = registering
            self.writer = (directory / "writer.lock").open("a")
            try:
                fcntl.flock(self.writer, fcntl.LOCK_EX | fcntl.LOCK_NB)
                if registering is not None:
                    (registering / "owner.json").write_bytes(
                        canonical(
                            {"schema": "private-website-stage/1", "id": self.stage.name, "owner": owner}
                        )
                    )
                    # Publish the owner and held writer lock together. A killed
                    # registration can leave only small metadata; no public
                    # content is written until this constructor returns.
                    registering.rename(self.stage)
            except BaseException:
                self.writer.close()
                if registering is not None and registering.exists():
                    shutil.rmtree(registering)
                raise

    def close(self, *, discard=True):
        if self.writer is None:
            return
        try:
            if discard:
                with stage_registry(self.root):
                    if self.stage.exists():
                        shutil.rmtree(self.stage)
        finally:
            self.writer.close()
            self.writer = None


def previous_release(root):
    current = root / "current"
    if current.exists() and not current.is_symlink():
        raise ValueError("website current must be its managed release symlink")
    if not current.is_symlink():
        return None
    previous_root = current.resolve(strict=True)
    try:
        proof = json.loads((previous_root / ".publication.json").read_bytes())
    except FileNotFoundError:
        return None
    # Early desktop releases copied the compiler's publication policy here.
    # It owns collection/configuration facts, not authenticated file contents;
    # keep serving that release and authenticate this publication's CAS bytes.
    if "files" not in proof:
        return None
    return previous_root, proof["files"]


def projection_identity(upload, plan):
    # The compiler's small ownership summaries close the public tree. Bind the
    # projection implementation too, so changing publication rules reprojects
    # once without making every warm run open all ownership/CAS leaves.
    recipe = {
        name: hashlib.sha256(Path(__file__).with_name(name).read_bytes()).hexdigest()
        for name in ("publish_website.py", "publication_manifest.py", "upload_to_s3.py")
    }
    return hashlib.sha256(
        canonical([plan["scopeInputs"], plan["selectedCollections"], upload._CFG, recipe])
    ).hexdigest()


def prepared_release(root, input_identity):
    try:
        record = json.loads((root / ".prepared-release.json").read_bytes())
    except FileNotFoundError:
        return None
    if record.get("input") != input_identity:
        return None
    identity = record["id"]
    if not isinstance(identity, str) or not re.fullmatch("[a-f0-9]{64}", identity):
        raise ValueError("invalid prepared website release")
    target = root / "releases" / identity
    if not target.is_dir():
        return None
    if target.resolve() != target:
        raise ValueError("redirected prepared website release")
    return {"id": identity, "count": record["count"], "unchanged": True}


def prepare_release(
    upload, root, plan, *, dry_run=False, immutable_only=False, stage_id=None, observed=None, session=None
):
    """Complete an immutable release without changing the live origin."""
    input_identity = projection_identity(upload, plan)
    previous_prepared = prepared_release(root, input_identity)
    if previous_prepared is not None:
        print(f"[website:plan] unchanged complete release={previous_prepared['id'][:16]}", flush=True)
        return previous_prepared
    rows = list(plan["objects"])
    # A release name binds its entire public tree. A completed directory is
    # the idempotence boundary.
    identity = hashlib.sha256(canonical(sorted((row["key"], row["sha256"]) for row in rows))).hexdigest()
    releases = root / "releases"
    target = releases / identity
    existed = target.exists()
    prepared_result = {"id": identity, "count": len(rows), "unchanged": existed}
    print(
        f"[website:plan] {len(plan['selectedCollections'])} collections; "
        f"{len(rows)} public objects; release={identity[:16]}",
        flush=True,
    )
    if dry_run:
        return prepared_result
    releases.mkdir(exist_ok=True)
    prepared = private_stage(root, stage_id)
    predecessor = previous_release(root) if not existed else None
    if immutable_only:
        if target.exists():
            return prepared_result
        stage = prepared / "files"
        stage.mkdir(exist_ok=True, mode=0o700)
        staged_rows = immutable_staging_plan(upload, plan)["objects"]
        observed = materialize_rows(staged_rows, stage, record=True, predecessor=predecessor)
        temporary = prepared / "proof.tmp"
        temporary.write_bytes(canonical({"generation": plan["generation"], "files": observed}))
        temporary.replace(prepared / "proof.json")
        return prepared_result
    if not target.exists():
        if observed is None:
            observed = (
                json.loads((prepared / "proof.json").read_bytes())["files"]
                if (prepared / "proof.json").is_file()
                else {}
            )
        stage = prepared / "files"
        stage.mkdir(parents=True, exist_ok=True, mode=0o700)
        expected = {row["key"]: row["sha256"] for row in rows}
        for name in list(observed):
            if expected.get(name) != observed[name]["sha256"]:
                (stage / relative(name)).unlink(missing_ok=True)
                del observed[name]
        observed = materialize_rows(
            rows, stage, observed=observed, record=True, predecessor=predecessor, session=session
        )
        (stage / ".publication.json").write_bytes(canonical({"files": observed}))
        stage.rename(target)
    # This records completed bytes, not an activated website. finish owns the
    # subsequent origin switch; a failed build never reaches preparation.
    record = root / (".prepared-release-" + str(uuid.uuid4()) + ".tmp")
    try:
        record.write_bytes(canonical({"input": input_identity, **prepared_result}))
        record.replace(root / ".prepared-release.json")
    finally:
        record.unlink(missing_ok=True)
    return prepared_result


def activate_release(root, identity):
    """Select only a completed release and restore the prior origin on failure."""
    target = root / "releases" / identity
    current = root / "current"
    previous = current.readlink() if current.is_symlink() else None
    if current.exists() and not current.is_symlink():
        raise ValueError("website current must be its managed release symlink")
    # Keep the origin implementation in sync with the checked-out publisher,
    # outside the public release tree. Identity settings remain host-owned.
    origin = root / "private_docs_server.py"
    source_program = Path(__file__).with_name("private_docs_server.py").read_bytes()
    previous_program = origin.read_bytes() if origin.exists() else None
    origin_changed = previous_program != source_program
    services = SERVICES
    states = subprocess.run(
        ["systemctl", "--user", "is-active", *services],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        check=False,
    ).stdout.splitlines()
    was_active = {
        service: index < len(states) and states[index] == "active" for index, service in enumerate(services)
    }

    def install_program(contents):
        if contents is None:
            origin.unlink(missing_ok=True)
            return
        program = root / (".origin-" + str(uuid.uuid4()))
        try:
            program.write_bytes(contents)
            program.chmod(0o600)
            program.replace(origin)
        finally:
            program.unlink(missing_ok=True)

    temporary = root / (".current-" + str(uuid.uuid4()))

    def switch(value):
        temporary.symlink_to(value)
        temporary.replace(current)

    try:
        if origin_changed:
            install_program(source_program)
        if previous != target.relative_to(root):
            switch(target.relative_to(root))
        if origin_changed or not was_active[services[0]]:
            subprocess.run(
                ["systemctl", "--user", "restart" if was_active[services[0]] else "start", services[0]],
                check=True,
            )
            subprocess.run(["systemctl", "--user", "is-active", "--quiet", services[0]], check=True)
        if not was_active[services[1]]:
            subprocess.run(["systemctl", "--user", "start", services[1]], check=True)
    except BaseException:
        # Restore both the program and the selected tree before restoring the
        # previous service state. A healthy tunnel need not be interrupted.
        if origin_changed:
            install_program(previous_program)
        if previous is not None:
            switch(previous)
        else:
            current.unlink(missing_ok=True)
        for service in services:
            action = (
                "restart"
                if was_active[service] and service == services[0] and origin_changed
                else "start"
                if was_active[service]
                else "stop"
            )
            subprocess.run(["systemctl", "--user", action, service], check=False)
        raise
    finally:
        temporary.unlink(missing_ok=True)
    print("[website] ready: private site projection installed", flush=True)


class WebsitePublication:
    """Private-origin delivery within the compiler's existing producer lifetime."""

    def __init__(self, upload, stage_id, *, dry_run=False, owner_pid=None):
        _, self.root = website_settings(allow_missing_root=dry_run)
        self.upload, self.stage_id, self.dry_run = upload, stage_id, dry_run
        self.stage = private_stage(self.root, stage_id) / "files"
        self.observed, self.prepared = {}, None
        self.predecessor = None
        self.materializer = None
        self.owner = None if dry_run else StageOwner(self.root, stage_id, owner_pid)

    def reuse(self, plan):
        self.prepared = prepared_release(self.root, projection_identity(self.upload, plan))
        if self.prepared is not None:
            print(f"[website:plan] unchanged complete release={self.prepared['id'][:16]}", flush=True)
        return self.prepared is not None

    def ready(self, rows):
        if self.dry_run:
            return 0, len(rows), 0
        if not self.observed:
            self.predecessor = previous_release(self.root)
        if self.materializer is None:
            self.materializer = (
                ThreadPoolExecutor(max_workers=min(16, os.cpu_count() or 1)),
                {},
                threading.Lock(),
            )
        self.stage.mkdir(parents=True, exist_ok=True, mode=0o700)
        before = len(self.observed)
        materialize_rows(
            rows,
            self.stage,
            observed=self.observed,
            record=True,
            predecessor=self.predecessor,
            session=self.materializer,
        )
        materialized = len(self.observed) - before
        return materialized, len(rows) - materialized, 0

    def prepare(self, plan):
        self.prepared = prepare_release(
            self.upload,
            self.root,
            plan,
            dry_run=self.dry_run,
            stage_id=self.stage_id,
            observed=self.observed,
            session=self.materializer,
        )

    def finish(self, identity):
        if self.prepared is None or identity != self.prepared["id"]:
            raise ValueError("website release differs from prepared publication")
        if not self.dry_run:
            activate_release(self.root, identity)
        count = self.prepared["count"]
        return (0, count, 0) if self.prepared["unchanged"] else (count, 0, 0)

    def close(self):
        if self.materializer is not None:
            self.materializer[0].shutdown(wait=True)
            self.materializer = None
        if self.owner is not None:
            self.owner.close()


def deploy(upload, root, *, dry_run=False, immutable_only=False, stage_id=None, owner_pid=None):
    inputs = committed_inputs(upload)
    collections = upload._publication_scope(inputs=inputs)
    plan = committed_plan(upload, collections, inputs=inputs, portal=upload._PUBLISH["portal"])
    from publication.publication_handoff import captured

    captured(plan["generation"])
    stage_id = stage_id or str(uuid.uuid4())
    owner = None if dry_run else StageOwner(root, stage_id, owner_pid)
    try:
        prepared = prepare_release(
            upload, root, plan, dry_run=dry_run, immutable_only=immutable_only, stage_id=stage_id
        )
        if not dry_run and not immutable_only:
            activate_release(root, prepared["id"])
    finally:
        if owner is not None:
            owner.close(discard=not immutable_only or sys.exc_info()[0] is not None)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    preflight = parser.add_mutually_exclusive_group()
    preflight.add_argument("--check", action="store_true")
    preflight.add_argument("--prepare", action="store_true")
    parser.add_argument("--all", action="store_true", help="显式发布整个网站")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    if args.prepare and args.dry_run:
        parser.error("--prepare 与 --dry-run 不能同时使用")
    discard = os.environ.get("AIRI_WEBSITE_STAGE_DISCARD") == "1"
    if not (args.check or args.prepare or args.all or discard):
        parser.error("网站按完整 release 切换，须显式使用 --all（make 使用 ALL=1）")
    access, root = website_settings(allow_missing_root=args.check or args.prepare or args.dry_run or discard)
    if args.check:
        print("[website] desktop private-origin configuration available")
        return
    if args.prepare:
        prepare_website_host(root, access)
        return
    stage_id = os.environ.get("AIRI_WEBSITE_STAGE_ID")
    if discard:
        discard_stage(root, stage_id)
        return
    import upload_to_s3 as upload

    with renderer_reader(upload):
        deploy(
            upload,
            root,
            dry_run=args.dry_run,
            immutable_only=os.environ.get("AIRI_PUBLICATION_STAGE_ONLY") == "1",
            stage_id=stage_id,
            owner_pid=int(os.environ["AIRI_WEBSITE_STAGE_OWNER"])
            if "AIRI_WEBSITE_STAGE_OWNER" in os.environ
            else None,
        )


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError) as error:
        raise SystemExit("[website] " + str(error)) from None
