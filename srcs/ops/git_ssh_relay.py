"""Git's SSH transport: direct first, SSH relay on intranet connectivity failure."""

import shlex
import subprocess
import sys
import tempfile

from host_config import internal_host
from network_relay import NETWORK_FAILURE, relay_candidates, ssh_argv


def main():
    args = sys.argv[1:]
    # Git's capability probe must keep its native SSH response.
    # A failed SSH session must not be replayed after it has emitted Git's
    # protocol. Buffer stderr only; repository bytes still stream normally.
    emitted = 0
    with tempfile.TemporaryFile() as errors:
        direct = subprocess.Popen(
            ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", *args],
            stdout=subprocess.PIPE,
            stderr=errors,
        )
        while block := direct.stdout.read1(65536):
            emitted += len(block)
            sys.stdout.buffer.write(block)
            sys.stdout.buffer.flush()
        status = direct.wait()
        errors.seek(0)
        error = errors.read()
    host = next(
        (
            value.split("@")[-1]
            for value in args
            if not value.startswith("-") and internal_host(value.split("@")[-1])
        ),
        "",
    )
    if status and not emitted and host and NETWORK_FAILURE.search(error.decode(errors="replace")):
        for relay in relay_candidates():
            # Do not replay after a peer emitted Git protocol bytes.
            with tempfile.TemporaryFile() as errors:
                remote = subprocess.Popen(
                    [
                        *ssh_argv(relay),
                        shlex.join(
                            [
                                "ssh",
                                "-o",
                                "BatchMode=yes",
                                "-o",
                                "StrictHostKeyChecking=yes",
                                "-o",
                                "ConnectTimeout=10",
                                *args,
                            ]
                        ),
                    ],
                    stdout=subprocess.PIPE,
                    stderr=errors,
                )
                with remote.stdout:
                    while block := remote.stdout.read1(65536):
                        emitted += len(block)
                        sys.stdout.buffer.write(block)
                        sys.stdout.buffer.flush()
                status = remote.wait()
                errors.seek(0)
                error = errors.read()
            if not status or emitted or not NETWORK_FAILURE.search(error.decode(errors="replace")):
                if not status:
                    print(f"[network:relay] Git {host} via {relay}", file=sys.stderr)
                break
    sys.stderr.buffer.write(error)
    return status


if __name__ == "__main__":
    raise SystemExit(main())
