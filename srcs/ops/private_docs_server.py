#!/usr/bin/env python3
"""Loopback static origin requiring an owner Cloudflare Access JWT on every read.

No password or local cookie fallback. Public keys come only from the configured
Access team, never from a URL supplied by the request or token.
"""

import argparse
import json
import mimetypes
import os
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit

import jwt


class AccessIdentity:
    def __init__(self, config):
        self.issuer = config["issuer"].rstrip("/")
        if not re.fullmatch(r"https://[a-z0-9-]+\.cloudflareaccess\.com", self.issuer):
            raise ValueError("invalid Cloudflare Access team issuer")
        self.audience = config["audience"]
        if not re.fullmatch(r"[a-f0-9]{64}", self.audience):
            raise ValueError("invalid Cloudflare Access application audience")
        self.email = config["email"].lower()
        self.keys = jwt.PyJWKClient(
            self.issuer + "/cdn-cgi/access/certs", cache_jwk_set=True, lifespan=3600, timeout=10
        )

    def permits(self, token):
        if not token or len(token) > 16384:
            return False
        try:
            header = jwt.get_unverified_header(token)
            if header.get("alg") != "RS256" or not isinstance(header.get("kid"), str):
                return False
            key = self.keys.get_signing_key_from_jwt(token)
            claims = jwt.decode(
                token,
                key.key,
                algorithms=["RS256"],
                issuer=self.issuer,
                audience=self.audience,
                options={"require": ["exp", "iat", "iss", "aud", "sub", "email"]},
            )
            return claims.get("type") == "app" and claims["email"].lower() == self.email
        except (jwt.PyJWTError, ValueError, TypeError, AttributeError, OSError):
            return False


class DocsServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, root, access, public_host):
        # Resolve the selected release once per request. Publishing a complete
        # release can then switch current without restarting active readers.
        self.root = Path(root).absolute()
        self.root.resolve(strict=True)
        self.identity = AccessIdentity(json.loads(Path(access).read_text()))
        self.public_host = public_host
        super().__init__(address, DocsHandler)


class DocsHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "Airis"

    def end_headers(self):
        # Prevent an unauthenticated browser/CDN cache hit after session expiry.
        # In-page reader caches still avoid duplicate network fetches.
        self.send_header("Cache-Control", "private, no-store")
        self.send_header("CDN-Cache-Control", "no-store")
        self.send_header("Cloudflare-CDN-Cache-Control", "no-store")
        self.send_header("Strict-Transport-Security", "max-age=31536000")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "same-origin")
        super().end_headers()

    def reply(self, status, body=b"", headers=None):
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def authorized(self):
        if self.headers.get("Host") != self.server.public_host:
            self.reply(403)
            return False
        if self.headers.get("X-Forwarded-Proto") != "https":
            self.reply(403)
            return False
        tokens = self.headers.get_all("Cf-Access-Jwt-Assertion", [])
        if len(tokens) != 1 or not self.server.identity.permits(tokens[0]):
            self.reply(403)
            return False
        return True

    def do_POST(self):
        self.close_connection = True
        if self.authorized():
            self.reply(405, headers={"Allow": "GET, HEAD"})

    do_PUT = do_POST
    do_DELETE = do_POST
    do_OPTIONS = do_POST
    do_PATCH = do_POST

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        # Check identity before resolving files, directory redirects or Range.
        if not self.authorized():
            return
        parsed = urlsplit(self.path)
        relative = unquote(parsed.path).lstrip("/")
        if "\0" in relative or any(part.startswith(".") for part in Path(relative).parts):
            self.reply(404)
            return
        root = self.server.root.resolve(strict=True)
        target = (root / relative).resolve()
        if not target.is_relative_to(root):
            self.reply(404)
            return
        if target.is_dir():
            if not parsed.path.endswith("/"):
                self.reply(308, headers={"Location": quote(parsed.path, safe="/%") + "/"})
                return
            target = (target / "index.html").resolve()
            if not target.is_relative_to(root):
                self.reply(404)
                return
        try:
            stream = target.open("rb")
        except (FileNotFoundError, IsADirectoryError, PermissionError):
            self.reply(404)
            return
        with stream:
            size = os.fstat(stream.fileno()).st_size
            start, end = 0, size - 1
            requested = self.headers.get("Range")
            if requested:
                match = re.fullmatch(r"bytes=(\d+)-(\d*)", requested)
                if not match or int(match[1]) >= size:
                    self.reply(416, headers={"Content-Range": "bytes */" + str(size)})
                    return
                start = int(match[1])
                end = min(end, int(match[2])) if match[2] else end
                if end < start:
                    self.reply(416)
                    return
            self.send_response(206 if requested else 200)
            self.send_header(
                "Content-Type", mimetypes.guess_type(target.name)[0] or "application/octet-stream"
            )
            self.send_header("Content-Length", str(end - start + 1))
            self.send_header("Accept-Ranges", "bytes")
            if requested:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.end_headers()
            if self.command != "HEAD":
                stream.seek(start)
                remaining = end - start + 1
                while remaining:
                    data = stream.read(min(65536, remaining))
                    if not data:
                        break
                    self.wfile.write(data)
                    remaining -= len(data)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["serve"])
    parser.add_argument("--access", required=True)
    parser.add_argument("--root", required=True)
    parser.add_argument("--port", type=int, default=18680)
    parser.add_argument("--public-host", default="localhost")
    args = parser.parse_args()
    DocsServer(("127.0.0.1", args.port), args.root, args.access, args.public_host).serve_forever()


if __name__ == "__main__":
    main()
