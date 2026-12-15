#!/usr/bin/env bash
# Source this file before invoking npm directly on the Linux development host.
# make resolves the same project-configured runtime and optional browser libraries.
if [ -n "${ZSH_VERSION:-}" ]; then
  _docs_script="${(%):-%x}"
else
  _docs_script="${BASH_SOURCE[0]}"
fi
_docs_root="$(cd -- "$(dirname -- "$_docs_script")/../.." && pwd)"
if [ "$(uname -s)" = "Darwin" ]; then
  export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
fi
_docs_python_bin="$(sh "$_docs_root/srcs/ops/python-runtime.sh")"
if [ -n "$_docs_python_bin" ]; then
  export PATH="$_docs_python_bin:$PATH"
fi
_docs_node_major="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["nodeVersion"])' "$_docs_root/config/bootstrap.json")"
export PATH="$HOME/.local/node-v$_docs_node_major/bin:$HOME/.local/node-v${_docs_node_major%%.*}/bin:$PATH"
_docs_lfs_bin="$HOME/.local/share/docs-symbol-tools/git-lfs-3.6.1"
if [ -x "$_docs_lfs_bin/git-lfs" ]; then
  export PATH="$_docs_lfs_bin:$PATH"
fi
_docs_browser_lib="$HOME/.local/lib/docs-browser/usr/lib/x86_64-linux-gnu"
if [ -f "$_docs_browser_lib/libnss3.so" ]; then
  export LD_LIBRARY_PATH="$_docs_browser_lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi
unset _docs_script _docs_root _docs_node_major _docs_browser_lib _docs_lfs_bin _docs_python_bin
