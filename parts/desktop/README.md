# Desktop

A screen of an agent's own, with a real Chromium on it, for sites that need a browser or a login
and for any other program with a window. Off by default: `desktop` in the chart, for the office or
for one agent.

```
agent's container                     desktop's container (this folder)
agent-browser ─────── DevTools ─────▶ Chromium ┐
agent-desktop ─ accessibility bus ──▶          ├─ sway (no screen, no GPU) + waybar
any program ───── Wayland socket ───▶ windows  ┘        ▲
screen-relay ─────── localhost ─────▶ screen-relay ─────┘  screenshots, clicks, the viewer
```

- **[desktop.sh](desktop.sh)** starts it all and is the container's first process. Chromium is
  started again whenever its window closes; when anything else ends, so does the container, and
  Kubernetes starts it again.
- **Its sockets** are in `/run/desktop/session`, a folder the two containers share. The agent
  finds them by `XDG_RUNTIME_DIR`, `WAYLAND_DISPLAY` and `DBUS_SESSION_BUS_ADDRESS`, and
  agent-browser by the config `desktop.sh` writes for it (`AGENT_BROWSER_CONFIG`).
- **The pod's containers share their process ids.** agent-desktop looks up the process behind each
  app, and finds nothing across two process namespaces.
- **What lasts** is the browser's profile (`~/.local/share/desktop/chromium`) and `~/Downloads`,
  in the agent's home. Open tabs and session cookies come back after a restart too: on the way down
  the window is closed as a person would, since Chromium ended by a signal forgets what it
  hadn't written yet (up to 30 seconds of cookies).
- **[chromium-policy.json](chromium-policy.json)** keeps Chromium from saving passwords and from
  asking to sign in to a Google account of its own.

## Letting a person in

With `desktop.publicUrl`, screen-relay listens on the pod's address and asks everyone for its token,
which is in `/run/desktop/state`, for the agent and its desk. The desk makes a grant with it for each
link an admin asks for ([parts/desk/desktop.ts](../desk/desktop.ts)): control, for an hour.
The agent asks for a person with `desktop_help` and for an OK with `desktop_confirm`
([parts/post-office/desktops.ts](../post-office/desktops.ts)). One at a time holds the mouse and
keyboard: while an admin does, `screen-relay click`, `type` and `key` are refused, and agent-browser
still works.

On a phone, the button with a keyboard on it opens the phone's keyboard: what is typed or pasted in its
field goes to whatever has the focus on the desktop. "Hide text" covers it, for a password. The button is
ours, a patch on screen-relay ([nix/screen-relay-phone-keyboard.patch](../../nix/screen-relay-phone-keyboard.patch)).

There is no sound. A program that only speaks X11 runs through XWayland, from the desktop's side:
`swaymsg exec <program>`, or `foot` on the screen.

## Codex in `auto` and `ask`

A Codex agent in these modes runs its commands in a sandbox without the pod's network, localhost
included, so agent-browser and screen-relay reach nothing from it: each call is a step out of the
sandbox, which the reviewer or an admin decides. In `bypass`, and for Claude Code, they just work.

## Trying it

```sh
$(nix build --print-out-paths .#desktop-image) | docker load
docker run -d --name desktop --network host --shm-size 512m wstack-desktop:latest
curl -s http://127.0.0.1:9333/json/version    # Chromium
```

then open http://127.0.0.1:8792 for the viewer. This folder's files can be mounted over the
image's (`/etc/wstack/desktop`) to try a change without building.
