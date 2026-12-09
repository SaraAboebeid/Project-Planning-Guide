#!/bin/sh
# Runs when the web container starts (nginx image: /docker-entrypoint.d/).
# Writes /etc/nginx/base_path.conf, included by nginx.conf. With BASE_PATH set
# (e.g. /renovation-planner) requests that still carry the subfolder - a reverse
# proxy that passes it through - are mapped onto the site root; a proxy that
# strips it needs nothing, and both work. Without BASE_PATH the file is empty.
set -eu
OUT=/etc/nginx/base_path.conf
B=$(printf '%s' "${BASE_PATH:-}" | sed 's#^/*##; s#/*$##')
if [ -z "$B" ]; then
  : > "$OUT"
  exit 0
fi
case "$B" in
  *[!A-Za-z0-9._/-]*) echo "BASE_PATH may only contain letters, digits, . _ - and /: '$BASE_PATH'" >&2; exit 1 ;;
esac
cat > "$OUT" <<EOF
location = /$B { return 301 /$B/; }
location ^~ /$B/ { rewrite ^/$B(/.*)\$ \$1 last; }
EOF
echo "base-path: serving under /$B/"
