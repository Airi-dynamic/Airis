"""Small, append-only observations of an accepted transfer, not admission proof.

The accepted plan owns keys and bytes. Receipts store only changed/error indices;
unchanged objects are counted, not copied into another giant JSON inventory.
Missing final receipt means interrupted, never successfully published/read back.
"""

import hashlib
import json
import os
import re
import tempfile
from pathlib import Path


class AcceptedTransferReceipt:
    def __init__(self, plan, plan_sha256, *, chunk_size=4096):
        if (
            plan.get("target") != "pre"
            or not re.fullmatch(r"[a-f0-9]{64}", plan_sha256 or "")
            or not isinstance(chunk_size, int)
            or chunk_size < 1
            or chunk_size > 4096
        ):
            raise ValueError("accepted PRE plan and bounded receipt chunks required")
        parent = Path(plan["manifest"]).absolute().parent
        if parent.resolve(strict=True) != parent:
            raise ValueError("redirected transfer receipt parent")
        objects = plan["objects"]
        self.indices = {"pre/" + row["key"]: index for index, row in enumerate(objects)}
        if len(self.indices) != len(objects) or not objects:
            raise ValueError("unique nonempty accepted transfer inventory required")
        self.directory = Path(tempfile.mkdtemp(prefix="transfer-", dir=parent))
        self.header = {
            "schema": "PublicationTransferReceipt/1",
            "target": "pre",
            "release": plan["release"],
            "generation": plan["generation"],
            "endpoint": plan["endpoint"],
            "bucket": plan["bucket"],
            "planSha256": plan_sha256,
            "expected": len(objects),
        }
        self.seen = bytearray(len(objects))
        self.counts = {"uploaded": 0, "unchanged": 0, "error": 0}
        self.parts = []
        self.pending = []
        self.chunk_size = chunk_size
        self.closed = False

    def _write(self, name, value):
        data = (json.dumps(value, ensure_ascii=True, separators=(",", ":")) + "\n").encode()
        filename = self.directory / name
        # The new private directory is never reused; no in-place replacement.
        fd = os.open(filename, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "wb") as output:
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        return {"file": name, "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)}

    def _flush(self):
        if self.pending:
            rows = self.pending
            ref = self._write(
                "part-%06d.json" % len(self.parts), {"schema": "PublicationTransferDelta/1", "rows": rows}
            )
            self.parts.append({**ref, "rows": len(rows)})
            self.pending = []

    def record(self, key, outcome, detail=None):
        if self.closed or outcome not in self.counts or key not in self.indices:
            raise ValueError("invalid transfer observation")
        index = self.indices[key]
        if self.seen[index]:
            raise ValueError("duplicate transfer observation")
        self.seen[index] = 1
        self.counts[outcome] += 1
        if outcome != "unchanged":
            self.pending.append(
                {
                    "index": index,
                    "outcome": outcome,
                    **({"error": str(detail)[:4000]} if outcome == "error" else {}),
                }
            )
            if len(self.pending) >= self.chunk_size:
                self._flush()

    def finish(self, error=None):
        if self.closed:
            raise ValueError("transfer receipt already closed")
        self._flush()
        observed = sum(self.counts.values())
        success = observed == self.header["expected"] and not self.counts["error"] and error is None
        value = {
            **self.header,
            "status": "transferred" if success else "incomplete",
            "counts": self.counts,
            "observed": observed,
            "unobserved": self.header["expected"] - observed,
            "parts": self.parts,
            "onlineVerified": False,
            "boundary": "Transfer observations only. LIST/HEAD reuse is not HTTP byte readback; unchanged mutable entry points still require current online checks.",
            **({"error": str(error)[:4000]} if error is not None else {}),
        }
        ref = self._write("receipt.json", value)
        directory_fd = os.open(self.directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
        self.closed = True
        return {
            "path": str(self.directory / ref["file"]),
            "sha256": ref["sha256"],
            "status": value["status"],
            "counts": self.counts,
            "onlineVerified": False,
        }
