#!/bin/sh
# Return the Python directory for Make and sourced development shells.
# Keep an explicitly selected interpreter; prefer the project's installed venv
# over the operating system's Python, which may lack publication dependencies.
current=$(command -v python3 2>/dev/null || true)
preferred=$current
case "$current" in
  /usr/bin/python3 | /bin/python3) preferred= ;;
esac
for candidate in \
  "${VIRTUAL_ENV:+$VIRTUAL_ENV/bin/python3}" \
  "$preferred" \
  "$HOME/.local/share/docs-dev-venv/bin/python3" \
  "$current" \
  /opt/homebrew/bin/python3 \
  /usr/local/bin/python3; do
  if [ -x "$candidate" ] && "$candidate" -c 'import sys; sys.exit(sys.version_info < (3, 10))' 2>/dev/null; then
    dirname -- "$candidate"
    exit 0
  fi
done
if [ -n "$current" ]; then
  exec "$current" -B "$(dirname -- "$0")/bootstrap_python.py"
fi
printf '%s\n' 'Python 启动需要系统 python3 来准备便携运行时。' >&2
exit 1
