# On-Screen Touchpad

A GNOME Shell extension that shows a movable, always-on-top **touchpad with
left/right mouse buttons** for controlling the pointer on a touchscreen — built
for driving apps that need a real mouse (e.g. Wine apps) on a tablet.

Unlike a normal app window, it runs as **Shell chrome** (like the on-screen
keyboard), so it floats above everything and never steals focus from the window
you're driving. While it's active it **grabs the touchscreen** and injects a
real mouse via `uinput`, so the cursor stays visible and clicks/drags land
exactly like a physical mouse — no flicker, no lost input.

Toggle it from the **touchpad icon in the top bar**.

## Requirements

- **GNOME Shell 50** on **Wayland**.
- A touchscreen exposed via evdev (developed on a Microsoft Surface Pro 6 with
  the `linux-surface` kernel + `iptsd`).
- Write access to `/dev/uinput` and the touchscreen — i.e. membership in the
  `input` group. `install.sh` sets this up if it isn't already (no per-run root).

## Install

```bash
./install.sh
```

This:
1. Copies the extension to `~/.local/share/gnome-shell/extensions/`.
2. Compiles the GSettings schema (needed for preferences).
3. Sets up `/dev/uinput` access **only if needed** — a udev rule, the `uinput`
   module, and `input`-group membership, via `sudo`. If `/dev/uinput` is already
   writable by you, **no system changes are made and no sudo is used**.

Then **reload GNOME Shell** so the new code loads (Wayland can't hot-reload):

- Log out and back in, then `gnome-extensions enable onscreen-touchpad@aharbani.github.io`, **or**
- test in a nested shell: `dbus-run-session -- gnome-shell --nested --wayland`.

If you were just added to the `input` group, **log out and back in** for it to
take effect.

## Distribution — why not extensions.gnome.org?

This extension is distributed **only via this repo + `install.sh`**, not through
[extensions.gnome.org](https://extensions.gnome.org) (EGO). Two independent
reasons make EGO unworkable here:

1. **EGO ships only the extension zip.** The website unpacks the extension
   directory into `~/.local/share/gnome-shell/extensions/` and enables it — it
   never runs `install.sh`. But everything the script sets up is *required* for
   the pad to function and is out of that mechanism's reach: `/dev/uinput` write
   access, `input`-group membership, the udev rule, and the `uinput` kernel
   module. A website-installed copy would load and then fail the moment the
   helper tried to open `/dev/uinput` or grab the touchscreen.

2. **It would fail EGO's manual review anyway.** EGO expects shell-UI
   JavaScript. This extension bundles and spawns an external executable
   (`helper/onscreen-touchpad-helper`), owns a `/dev/uinput` virtual mouse, and
   `EVIOCGRAB`s an evdev device — privileged input handling that is outside the
   scope reviewers accept and reads as a security concern.

The realistic path to an EGO listing would be to split the project: ship the
privileged part (the uinput helper + udev rule) as a separately-installed system
service (a distro package or systemd unit) and put a thin, UI-only extension on
EGO that talks to it over D-Bus. Even then it wouldn't deliver EGO's one-click
promise, since it's useless without the separately-installed service — so the
`install.sh` model here is the right fit.

## Usage

Tap the **touchpad icon** in the top bar to show/hide the pad.

While the pad is shown it can be **armed** (driving the pointer) or **idle**:

- **Tap the pad** to arm it (it grabs the touchscreen; the whole screen becomes
  a trackpad surface for the pointer).
- **Tap anywhere off the pad** to idle it — the grab releases so normal touch
  works again, and the pad stays floating. (That boundary tap is consumed.)
- **Drag the title bar** to move the pad; **tap the title bar** to hide it.

The pad **follows screen rotation** — whether you rotate automatically
(auto-rotate) or by hand (Settings, or `Ctrl`+`Alt`+arrow). On rotation it
re-maps the touch surface and repositions itself, keeping the **same distance to
whichever screen edge it was nearer** (so a right-docked pad stays snug on the
right, a left-docked pad on the left).

### Gestures (on the pad surface)

| Gesture | Action |
|---|---|
| One-finger drag | move the cursor |
| Short tap | left click |
| Two quick taps | double click |
| Double-tap, then hold & drag | drag (press-and-hold left button, move, release on lift) |
| **Scroll** switch on, then one-finger drag | scroll (up/down = vertical, left/right = horizontal) |
| **Left** switch on, then pad drag | **drag-lock**: left button held down; pad drags; stays held until slid off |

The three controls render as **shallow, raised buttons**. **Left** and **Scroll**
are **slide switches** whose knob rides a recessed **track**; the knob is wide, so
the travel is short — a small nudge past the middle toggles it. The track
highlights while on, and stays on until slid off or the pad is hidden.

- **Left** switch: holds the left mouse button down (for drag / drag-select).
  A quick **tap** on it (no slide) fires a normal left click, with a **color
  flash** for feedback.
- **Scroll** switch: turns single-finger pad drags into wheel scrolling.
- **Right Click** button: single click, with a **color flash** for feedback.
- **The two switches are mutually exclusive:** while one is engaged, the other
  two controls are **disabled** (dimmed and non-interactive), so only one mode is
  ever active at a time.
- The pad surface **brightens** while a drag is active (including the Left switch).

## Preferences

Open with the gear next to the extension in the Extensions app, or:

```bash
gnome-extensions prefs onscreen-touchpad@aharbani.github.io
```

- **Layout** — Landscape and Portrait sizing, each Width % / Height % (steps of
  5). Sizes are a percentage of the base pad; applied to the current orientation
  and re-applied on rotation.
- **Behavior** — double-tap-to-drag delay, two-finger right-click on/off.
- **Pointer** — pointer speed (cursor travel multiplier).
- **Scroll** — scroll step (px per wheel tick; smaller = faster) and
  natural/reversed toggles for vertical and horizontal.

Changes apply live.

## How it works

- **UI:** GNOME Shell chrome (`Main.layoutManager.addChrome`) — floats above all
  windows, never participates in window focus/activation.
- **Injection:** a stdlib-only Python helper (`helper/onscreen-touchpad-helper`)
  owns a `/dev/uinput` virtual mouse and, while the pad is armed, `EVIOCGRAB`s
  the touchscreen so the compositor sees **only** the injected mouse — never the
  raw touch. This single design choice is what eliminates the cursor flicker,
  sporadic clicks, and input-wedge you get when a touchscreen and an injected
  pointer fight over one seat.
- **Gestures:** recognized in `extension.js` from the helper's touch stream, in
  screen (stage) coordinates, so they follow display rotation. A tap defers its
  button release briefly so a follow-up touch becomes one continuous
  press — a clean drag, never a spurious double-click.
- **Rotation:** the touch-to-screen mapping uses the display's *actually-applied*
  transform, read from Mutter's `DisplayConfig` — so it tracks **both** auto and
  manual rotation (the accelerometer alone would only match auto-rotate). That
  query is **asynchronous and cached**: the extension runs inside the
  gnome-shell process that *hosts* `DisplayConfig`, so a synchronous call would
  deadlock the compositor's main loop. The result is refreshed on every
  monitor/orientation change.
- **Safety:** the kernel drops an `EVIOCGRAB` when the fd closes, so if the
  helper ever dies the touchscreen is released automatically — normal touch
  always comes back.

## Known limitations

- **Two-finger gestures are unreliable on this touchscreen.** `iptsd` collapses
  two fingers into a single alternating contact, so two-finger scroll can't be
  detected dependably. Scrolling is therefore a **single-finger scroll mode**
  (the Scroll switch), and two-finger right-click is **off by default**.
- **Rotation:** both automatic and manual rotation are tracked (via the applied
  display transform). Landscape and one portrait orientation are verified; the
  other 90° direction and 180° use best-guess coordinate mappings and may need
  adjustment.

## Troubleshooting

- **Touch seems stuck / unresponsive:** the pad is probably armed and grabbing.
  Tap off the pad to idle it, hide the pad, or disable the extension
  (`gnome-extensions disable onscreen-touchpad@aharbani.github.io`) — the grab
  releases immediately.
- **Logs:** `journalctl -f -o cat /usr/bin/gnome-shell | grep OnScreenTouchpad`
- **Iterate without logging out:** `dbus-run-session -- gnome-shell --nested --wayland`

## Uninstall

```bash
gnome-extensions disable onscreen-touchpad@aharbani.github.io
rm -rf ~/.local/share/gnome-shell/extensions/onscreen-touchpad@aharbani.github.io
# optional, to undo the system uinput setup:
sudo rm -f /etc/udev/rules.d/10-uinput.rules /etc/modules-load.d/uinput.conf
```

## Development

- `extension/` is the installed payload (extension.js, prefs.js, helper, icons,
  schema). `system/` holds the udev rule + module-load config. `install.sh`
  assembles and installs everything.
- Fixed tunables live at the top of `extension.js`; user-facing ones are
  GSettings keys in `schemas/…gschema.xml` (edit the schema, then reinstall to
  recompile).
