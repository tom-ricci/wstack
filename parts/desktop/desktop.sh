#!/usr/bin/env bash
# Runs one agent's desktop, in a container beside the agent's (chart/templates/_host.tpl):
# a session bus, the accessibility bus, a headless sway with a bar, Chromium, and screen-relay.
# None of it needs a GPU or a screen.
#
# It lives as long as sway, screen-relay and the buses do: when one of them ends, the container
# does, and its restart policy starts the desktop again. Chromium alone is started again here,
# since a person or the agent may close its window.
#
# Expects (the chart sets them):
#   WSTACK_DESKTOP_DIR         the folder the agent's container shares, for the sockets
#   WSTACK_DESKTOP_RESOLUTION  the screen's size, 1280x720
#   WSTACK_DESKTOP_CDP_PORT    Chromium's DevTools, on localhost: what agent-browser drives
#   WSTACK_DESKTOP_PORT        screen-relay, on localhost
#   WSTACK_DESKTOP_URL         where the admins open it from outside, if they can: screen-relay then
#                              listens on the pod's address, and asks everyone for its token
# The image sets WSTACK_DESKTOP_ETC, where sway's and the bar's settings are, and AT_SPI, the
# accessibility bus's package.
set -euo pipefail

dir=${WSTACK_DESKTOP_DIR:-/run/desktop}
etc=${WSTACK_DESKTOP_ETC:-/etc/wstack/desktop}
cdp=${WSTACK_DESKTOP_CDP_PORT:-9333}
port=${WSTACK_DESKTOP_PORT:-8792}
size=${WSTACK_DESKTOP_RESOLUTION:-1280x720}

# the sockets. The folder outlives the container (not the pod), so what a killed desktop left in
# it goes first. The folder itself is the chart's and open to the group, which a runtime folder
# mustn't be, so it is one level down
export XDG_RUNTIME_DIR=$dir/session
rm -rf "$XDG_RUNTIME_DIR"
mkdir -p -m 700 "$XDG_RUNTIME_DIR"
export DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/bus
# screen-relay keeps its session's state here, not in the agent's home: it ends with the pod
export XDG_STATE_HOME=$dir/state
rm -rf "$XDG_STATE_HOME"
mkdir -p -m 700 "$XDG_STATE_HOME"

# agent-browser drives this Chromium, and not one of its own, with this as AGENT_BROWSER_CONFIG
printf '{ "cdp": "%s" }\n' "$cdp" > "$dir/agent-browser.json"

wait_for() { # wait_for <what> <command...>: until the command works, 15 seconds at most
  local what=$1; shift
  for _ in $(seq 150); do "$@" >/dev/null 2>&1 && return 0; sleep 0.1; done
  echo "desktop: $what did not start" >&2
  exit 1
}

# the buses. Chromium offers its accessibility tree (agent-desktop reads it) when a client of the
# bus says a reader is there
dbus-daemon --config-file="$etc/dbus.conf" --address="$DBUS_SESSION_BUS_ADDRESS" --nofork --nopidfile &
bus=$!
wait_for "the session bus" test -S "$XDG_RUNTIME_DIR/bus"
"$AT_SPI/libexec/at-spi-bus-launcher" --launch-immediately &
wait_for "the accessibility bus" dbus-send --session --print-reply --dest=org.a11y.Bus /org/a11y/bus \
  org.freedesktop.DBus.Properties.Set string:org.a11y.Status string:IsEnabled variant:boolean:true

# sway draws on the cpu, on one output of its own that nothing shows
WLR_BACKENDS=headless WLR_RENDERER=pixman WLR_HEADLESS_OUTPUTS=1 WLR_LIBINPUT_NO_DEVICES=1 \
  sway -c "$etc/sway.conf" &
sway=$!
export WAYLAND_DISPLAY=wayland-1
wait_for sway test -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY"
SWAYSOCK=$(ls "$XDG_RUNTIME_DIR"/sway-ipc.*.sock)
export SWAYSOCK
wait_for "sway's control socket" swaymsg -t get_version
swaymsg -- output '*' resolution "$size" >/dev/null

# Chromium, with a profile in the agent's home, so its logins last. A Chromium that was killed
# leaves its locks behind and then refuses the profile; no other Chromium uses this one
profile=$HOME/.local/share/desktop/chromium
mkdir -p "$profile" "$HOME/Downloads"
flags=(
  --ozone-platform=wayland --start-maximized --disable-gpu
  --user-data-dir="$profile" --password-store=basic
  --remote-debugging-address=127.0.0.1 --remote-debugging-port="$cdp"
  --force-renderer-accessibility
  --no-first-run --no-default-browser-check --hide-crash-restore-bubble
)
# its sandbox needs user namespaces, which some nodes or seccomp profiles refuse
if ! unshare --user true 2>/dev/null; then
  echo "desktop: no user namespaces here, so Chromium runs without its sandbox" >&2
  flags+=(--no-sandbox --test-type)
fi
stopping=$XDG_RUNTIME_DIR/stopping
browser() {
  while [ ! -e "$stopping" ]; do
    rm -f "$profile"/Singleton{Lock,Cookie,Socket}
    ACCESSIBILITY_ENABLED=1 chromium "${flags[@]}" || true
    sleep 1
  done
}
browser &
browser=$!

# its token goes to a file in the state folder, for the agent and its desk (SCREEN_RELAY_TOKEN_FILE);
# it also prints a link with the token in it, which is kept out of the container's log
public=()
[ -z "${WSTACK_DESKTOP_URL:-}" ] || public=(--bind 0.0.0.0 --public "$WSTACK_DESKTOP_URL")
screen-relay up --backend wayland --display "$WAYLAND_DISPLAY" --port "$port" \
  --audio-output off --mic off "${public[@]}" \
  > >(while IFS= read -r line; do printf '%s\n' "${line/token=*/token=...}"; done) 2>&1 &
relay=$!

# a pod being stopped: Chromium's window is closed first, the way a person would, and Chromium gets
# 10 seconds to end. It then writes down its cookies and its tabs, which a signal makes it lose
stop() {
  trap '' TERM INT
  touch "$stopping"
  swaymsg '[app_id="^chromium"] kill' >/dev/null 2>&1 || true
  for _ in $(seq 100); do kill -0 "$browser" 2>/dev/null || break; sleep 0.1; done
  kill -TERM "$relay" "$sway" "$bus" 2>/dev/null || true
  exit "$1"
}
trap 'stop 0' TERM INT

echo "desktop: up, $size"
wait -n "$bus" "$sway" "$relay" || true
echo "desktop: a part of it ended, so all of it starts again" >&2
stop 1
