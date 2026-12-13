#!/bin/sh
# Runs only under the selected WSL distro. Never loads the Windows agy.exe.
set -eu
umask 077
mode=$1
shift
case "$mode" in
  create)
    case "$HOME" in /mnt/*|/root|/) exit 64;; esac
    command -v dbus-run-session >/dev/null || exit 69
    base="$HOME/.local/share/agentmux/agy-profiles"
    mkdir -p "$base"
    root=$(mktemp -d "$base/agy.XXXXXXXX")
    mkdir -p "$root/.gemini/config/agents" "$root/.runtime"
    cp -- "$1" "$root/.gemini/config/agents/agentmux-readonly.md"
    realpath -- "$root"
    exit 0
    ;;
  run) ;;
  *) exit 64;;
esac
root=$1
shift
[ -d "$root" ] && [ "$(realpath -- "$root")" = "$root" ] && [ -O "$root" ] &&
  [ "$(stat -c %a -- "$root")" = "700" ] || exit 77
bin="$HOME/.local/share/agentmux/agy-runtime/agy"
if [ ! -x "$bin" ]; then bin="$HOME/.local/bin/agy"; fi
[ -x "$bin" ] || { echo 'Install the official Linux Antigravity CLI in this WSL distro first.' >&2; exit 69; }
# A fresh private D-Bus avoids the normal user's desktop keyring. Reset the rest
# of the environment: no Windows credentials or API overrides reach this CLI.
# Keep interop solely so the managed AgentMux MCP server can launch Windows Node.
exec /usr/bin/env -i HOME="$root" USER="$(id -un)" PATH=/usr/local/bin:/usr/bin:/bin \
  XDG_CONFIG_HOME="$root/.config" XDG_DATA_HOME="$root/.local/share" XDG_CACHE_HOME="$root/.cache" \
  XDG_RUNTIME_DIR="$root/.runtime" LANG=C.UTF-8 WSL_INTEROP="${WSL_INTEROP:-}" \
  AGY_CLI_DISABLE_AUTO_UPDATE=true /usr/bin/dbus-run-session -- "$bin" "$@"
