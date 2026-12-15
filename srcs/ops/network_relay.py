"""Retry unreachable intranet reads through the machine's SSH relay.

HTTP bodies travel on SSH stdout. TLS verification happens at the relay using
the original URL. Git retries the whole fetch, retaining ordinary SSH host-key
and repository authentication checks. Authentication failures are not retried.
"""

import re
import shlex
import subprocess
import urllib.error
import urllib.parse
import urllib.request

from host_config import internal_host, relay_host

NETWORK_FAILURE = re.compile(
    r"could not resolve|name or service not known|temporary failure in name resolution|"
    r"no route to host|network is unreachable|connection (?:timed out|refused)|"
    r"failed to connect|operation timed out|nodename nor servname|ENOTFOUND|EHOSTUNREACH|"
    r"connection (?:closed by|reset by peer)|kex_exchange_identification:.*closed",
    re.I,
)


def ssh_argv(host):
    if not host or host.startswith("-") or any(c.isspace() for c in host):
        raise ValueError("SSH relay must be one host alias or user@host")
    return [
        "ssh",
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "ForwardAgent=no",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        host,
    ]


def relay_candidates():
    """Use explicitly configured routes and peers from the local sync agent."""
    from host_config import load_host_config

    network = load_host_config().get("network", {})
    peers = [relay_host(), *network.get("sshRelays", [])]
    try:
        listing = subprocess.run(
            ["airisync", "peer", "list"], capture_output=True, text=True, check=True, timeout=8
        ).stdout
        peers.extend(row.split()[1] for row in listing.splitlines()[1:] if len(row.split()) >= 2)
    except (OSError, subprocess.SubprocessError):
        pass
    return list(
        dict.fromkeys(
            p for p in peers if p and re.fullmatch(r"[A-Za-z0-9_.@:-]+", p) and not p.startswith("-")
        )
    )


def git_environment(env):
    if not relay_host() and not relay_candidates():
        return env
    import sys
    from pathlib import Path

    env = {
        **env,
        "GIT_SSH_COMMAND": shlex.join([sys.executable, str(Path(__file__).with_name("git_ssh_relay.py"))]),
    }
    # Private Go modules and source declarations use both URL spellings.
    # Keep the existing Git config entries, adding only configured intranet
    # hosts. Each hop keeps its normal repository credentials and host checks.
    from host_config import load_host_config

    hosts = load_host_config().get("network", {}).get("gitHosts", [])
    count = int(env.get("GIT_CONFIG_COUNT", "0"))
    for host in hosts:
        if not internal_host(host) or not re.fullmatch(r"[A-Za-z0-9.-]+", host):
            raise ValueError("Git relay host must belong to an internal domain")
        env[f"GIT_CONFIG_KEY_{count}"] = f"url.git@{host}:.insteadOf"
        env[f"GIT_CONFIG_VALUE_{count}"] = f"https://{host}/"
        count += 1
    env["GIT_CONFIG_COUNT"] = str(count)
    return env


def urlopen(url, *, timeout=60):
    """GET a resource with read/headers/close on both direct and relay reads."""
    host = urllib.parse.urlsplit(url).hostname or ""
    try:
        if internal_host(host):
            return urllib.request.build_opener(urllib.request.ProxyHandler({})).open(url, timeout=timeout)
        return urllib.request.urlopen(url, timeout=timeout)
    except urllib.error.HTTPError:
        raise
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        relays = relay_candidates()
        if (
            not relays
            or not internal_host(host)
            or not (isinstance(error, (TimeoutError, ConnectionError)) or NETWORK_FAILURE.search(str(error)))
        ):
            raise
    import json
    import tempfile

    program = "import json,sys,urllib.request; u=json.load(sys.stdin); r=urllib.request.build_opener(urllib.request.ProxyHandler({})).open(u,timeout=60); import shutil; shutil.copyfileobj(r,sys.stdout.buffer)"
    output = tempfile.TemporaryFile()
    try:
        for relay in relays:
            output.seek(0)
            output.truncate()
            result = subprocess.run(
                [*ssh_argv(relay), "python3 -c " + shlex.quote(program)],
                input=json.dumps(url).encode(),
                stdout=output,
                stderr=subprocess.PIPE,
            )
            if result.returncode == 0:
                output.seek(0)
                output.headers = {}
                return output
            failures = result.stderr.decode(errors="replace")
            if (
                "HTTP Error 401" in failures
                or "HTTP Error 403" in failures
                or "CERTIFICATE_VERIFY_FAILED" in failures
            ):
                break
        raise OSError(f"cluster HTTP read failed for {host}: {failures.strip().splitlines()[-1:]}")
    except BaseException:
        output.close()
        raise


if __name__ == "__main__":
    import argparse
    import shutil

    parser = argparse.ArgumentParser(description="Download through the configured host network route")
    parser.add_argument("url")
    parser.add_argument("output")
    arguments = parser.parse_args()
    with urlopen(arguments.url) as response, open(arguments.output, "wb") as output:
        shutil.copyfileobj(response, output)
