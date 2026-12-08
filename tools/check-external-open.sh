#!/usr/bin/env bash
# Usage: bash tools/check-external-open.sh /path/to/installed/linuxqq-wayland-fix
set -eu
launcher=${1:?pass the path to the launcher}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export XDG_CONFIG_HOME="$work/config" XDG_CACHE_HOME="$work/cache"
export QQ_WAYLAND_FIX_LOG="$work/qq.log" QQ_WAYLAND_FIX_ANGLE=off
export QQ_WAYLAND_FIX_QQ="$work/qq" PATH="$work:$PATH"
export test_url='https://example.invalid/?q=a%20b&lang=zh#fragment'

cat > "$work/qq" <<'EOF'
#!/bin/sh
set -eu
[ "$1" = --ozone-platform=wayland ]
[ "$(sh -c 'echo "$XDG_SESSION_TYPE"')" = x11 ]
case "$LD_PRELOAD" in *libqq-wl-portal.so*) ;; *) exit 1 ;; esac
exec xdg-open "$test_url"
EOF
cat > "$work/xdg-open" <<'EOF'
#!/bin/sh
set -eu
[ "$#" = 1 ] && [ "$1" = "$test_url" ] || exit 1
printf 'session=<%s> preload=<%s>\n' "${XDG_SESSION_TYPE-unset}" "${LD_PRELOAD-unset}" > "$result"
exit 42
EOF
chmod +x "$work/qq" "$work/xdg-open"
export result="$work/result"
for session in wayland x11 '' unset; do
    if [[ $session == unset ]]; then unset XDG_SESSION_TYPE; else export XDG_SESSION_TYPE="$session"; fi
    # libc is already loaded. Use it to check that a user's preload survives.
    if [[ $session == wayland ]]; then export LD_PRELOAD=libc.so.6; else unset LD_PRELOAD; fi
    expected="session=<$session> preload=<${LD_PRELOAD-unset}>"
    rm -f "$result"
    status=0
    bash "$launcher" || status=$?
    if [[ $status != 42 || ! -f "$result" ]]; then
        cat "$QQ_WAYLAND_FIX_LOG" >&2
        exit 1
    fi
    if [[ $(cat "$result") != "$expected" ]]; then
        echo "Expected $expected, got $(cat "$result")" >&2
        exit 1
    fi
done
echo 'External opener environment and QQ screenshot session checks passed.'
