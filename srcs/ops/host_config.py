"""Private machine transport settings; never part of captured author inputs."""

import json
import os
from pathlib import Path


def load_host_config():
    file = Path(os.environ.get("AIRI_DOCS_HOST_CONFIG", Path.home() / ".config/airi-docs/host.json"))
    try:
        return json.loads(file.read_text())
    except FileNotFoundError:
        return {}


def internal_host(host):
    domains = load_host_config().get("network", {}).get("internalDomains", [])
    return any(host == item or host.endswith("." + item) for item in domains)


def relay_host():
    return load_host_config().get("network", {}).get("sshRelay")
