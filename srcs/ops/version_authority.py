"""Persist the Git-derived major and minor in the intranet publication bucket."""

import json
import re

KEY = "airi/version.yaml"
SCHEMA = "docs-version-authority/2"


def revision(value):
    return isinstance(value, str) and re.fullmatch(r"[a-f0-9]{40}(?:[a-f0-9]{24})?", value)


def version_pair(state):
    values = state.get("major"), state.get("minor")
    if any(type(value) is not int or value < 0 for value in values):
        raise ValueError("版本权威中的 major 和 minor 必须是非负整数")
    return values


def candidate_for(state):
    major, minor = version_pair(state)
    anchor, head = state.get("anchor"), state.get("head")
    if not revision(anchor) or not revision(head) or (minor == 0) != (head == anchor):
        raise ValueError("Git 大版本起点与提交序号不一致")
    candidate = {"schema": SCHEMA, "major": major, "minor": minor, "anchor": anchor, "head": head}
    if "siteHead" in state:
        if not revision(state["siteHead"]):
            raise ValueError("站点提交号无效")
        candidate["siteHead"] = state["siteHead"]
    return candidate


def reconcile(current, candidate, published, *, preview, site_moves_forward=None):
    if current is None or current.get("schema") is None:
        # The original bucket record predates Git counting. Adopt the major
        # already in production, with its dedicated anchor from this checkout.
        published_major, published_minor = published
        if (
            candidate["major"] != published_major
            or (current is not None and version_pair(current)[0] > published_major)
            or (not preview and candidate["minor"] < published_minor)
        ):
            raise ValueError("迁移版本权威需要当前已发布大版本对应的 Git 基线")
        return candidate
    if current.get("schema") != SCHEMA or current != candidate_for(current):
        raise ValueError("版本权威记录格式无效")

    old_major, old_minor = version_pair(current)
    major, minor = version_pair(candidate)
    previous_site = current.get("siteHead")
    incoming_site = candidate.get("siteHead")
    if not preview and previous_site and previous_site != incoming_site:
        if (
            not incoming_site
            or site_moves_forward is None
            or not site_moves_forward(previous_site, incoming_site)
        ):
            raise ValueError("站点提交未继承已登记的发布历史")
    # A framework may acquire fixes after its dedicated major anchor before
    # any site deploys it. The locally verified Git distance remains valid.
    if major == old_major + 1:
        return candidate
    if major != old_major or current["anchor"] != candidate["anchor"]:
        raise ValueError("Git 大版本起点与对象存储不一致，请同步主分支")
    if minor < old_minor or (minor == old_minor and current["head"] != candidate["head"]):
        if preview:
            return current
        raise ValueError("对象存储已记录更新或不同的提交，不能覆盖该版本号")
    return candidate


def synchronize(state, *, preview=False):
    from pathlib import Path
    from subprocess import DEVNULL, run

    from botocore.exceptions import ClientError
    from publication_manifest import captured_publication_policy

    from config import load_config, project_root

    candidate = candidate_for(state)
    marker = project_root() / ".registered-site.json"
    registration = json.loads(marker.read_text()) if marker.is_file() else {}
    site = registration.get("site")

    def site_moves_forward(before, after):
        if not site or not Path(site).is_absolute():
            return False
        return (
            run(
                ["git", "-C", site, "merge-base", "--is-ancestor", before, after],
                stdout=DEVNULL,
                stderr=DEVNULL,
            ).returncode
            == 0
        )

    config = load_config()
    # Version authorization precedes the build and depends on the destination,
    # even if a prior generation's local delivery artifacts are unavailable.
    with captured_publication_policy({"config": config}):
        import upload_to_s3 as upload
    target = config["s3"]
    access, secret = upload._load_credentials(config)
    if not access or not secret:
        raise RuntimeError("无法访问内网版本权威，请配置发布凭据或 SSH 签名中转")
    client = upload._create_client(
        access,
        secret,
        endpoint=target["endpoint"],
        region=target["region"],
        signature=target["signatureVersion"],
        preflight=True,
    )
    bucket = target["bucket"]
    try:
        for _ in range(8):
            try:
                response = client.get_object(Bucket=bucket, Key=KEY)
                current = json.loads(response["Body"].read())
                etag = response["ETag"]
            except ClientError as error:
                if error.response["Error"]["Code"] not in ("NoSuchKey", "404", "NotFound"):
                    raise
                current, etag = None, None
            if current is not None and not isinstance(current, dict):
                raise ValueError("版本权威记录格式无效")
            published = None
            if current is None or current.get("schema") is None:
                response = client.get_object(Bucket=bucket, Key=config["site"]["releaseFile"])
                version = json.loads(response["Body"].read()).get("version", "")
                prefix = re.match(r"^(\d+)\.(\d+)(?:\.|$)", version)
                if not prefix:
                    raise ValueError("无法从当前正式版确定版本权威的迁移基线")
                published = int(prefix[1]), int(prefix[2])
            desired = reconcile(
                current, candidate, published, preview=preview, site_moves_forward=site_moves_forward
            )
            if preview or desired == current:
                return desired

            try:
                client.put_object(
                    Bucket=bucket,
                    Key=KEY,
                    Body=(json.dumps(desired, separators=(",", ":")) + "\n").encode(),
                    ContentType="application/yaml",
                    CacheControl="no-store",
                    **({"IfMatch": etag} if etag else {"IfNoneMatch": "*"}),
                )
                return desired
            except ClientError as error:
                if error.response["ResponseMetadata"]["HTTPStatusCode"] not in (409, 412):
                    raise
        raise RuntimeError("对象存储版本状态一直在变化，请重试")
    finally:
        client.close()
