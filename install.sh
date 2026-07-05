#!/usr/bin/env bash
#
# Install the On-Screen Touchpad GNOME Shell extension and, if needed, set up
# /dev/uinput permissions so the pointer helper can run without root.
#
# System setup (udev rule, module load, input-group membership) uses sudo and
# is SKIPPED entirely if /dev/uinput is already writable by you.
set -euo pipefail

UUID="onscreen-touchpad@aharbani.github.io"
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$HERE/extension"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"

say() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }

# --- 1. Install the extension files ----------------------------------------
say "Installing extension to $DEST"
rm -rf "$DEST"
mkdir -p "$DEST"
cp -r "$SRC/." "$DEST/"
chmod +x "$DEST/helper/onscreen-touchpad-helper"

# Compile the GSettings schema so the preferences work.
if [ -d "$DEST/schemas" ]; then
    say "Compiling settings schema."
    glib-compile-schemas "$DEST/schemas"
fi

# --- 2. uinput permissions --------------------------------------------------
if [ -w /dev/uinput ]; then
    say "/dev/uinput is already writable — no system setup needed."
else
    say "Setting up /dev/uinput access (needs sudo)."
    sudo install -m 0644 "$HERE/system/10-uinput.rules" /etc/udev/rules.d/10-uinput.rules
    sudo install -m 0644 "$HERE/system/uinput.conf"      /etc/modules-load.d/uinput.conf
    sudo modprobe uinput || true
    sudo udevadm control --reload-rules
    sudo udevadm trigger /dev/uinput || true
    if ! id -nG | tr ' ' '\n' | grep -qx input; then
        say "Adding $USER to the 'input' group."
        sudo usermod -aG input "$USER"
        echo "   NOTE: log out and back in for the group change to take effect."
    fi
fi

# --- 3. Enable the extension ------------------------------------------------
say "Enabling the extension."
if gnome-extensions enable "$UUID" 2>/dev/null; then
    echo "   Enabled."
else
    echo "   Could not enable yet (normal on Wayland before a reload)."
fi

cat <<EOF

Done. On Wayland you must reload the shell before the extension loads:
  * log out and back in, then:   gnome-extensions enable $UUID
  * or test in a nested shell:   dbus-run-session -- gnome-shell --nested --wayland

Then click the touchpad icon in the top bar to show/hide the pad.
Logs:  journalctl -f -o cat /usr/bin/gnome-shell | grep OnScreenTouchpad
EOF
