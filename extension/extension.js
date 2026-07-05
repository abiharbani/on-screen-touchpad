// On-Screen Touchpad — a movable touchpad + mouse buttons for touchscreen use
// (e.g. driving Wine apps that need a real mouse), as GNOME Shell chrome.
//
// Validated architecture:
//   * While the pad is shown, a helper subprocess EVIOCGRABs the touchscreen so
//     the compositor sees NO touch — only an injected uinput mouse. That single
//     change removes the cursor flicker, sporadic clicks, and input-wedge that
//     come from a touchscreen and an injected pointer fighting on one seat.
//   * The helper is pure device I/O: it forwards touch state (finger count +
//     primary position, in device units) on stdout and injects the mouse on
//     stdin commands. ALL gesture recognition, hit-testing and panel movement
//     happen here, where the on-screen geometry is known.
//
// Because the touchscreen is grabbed while open, the pad can't rely on Clutter
// delivering touch to its actors — the actors are visual + hit-test targets,
// driven entirely by the helper's touch stream. To hide the pad you tap its
// title bar (you can't tap the top-bar icon while grabbed; clicking the icon
// with the injected cursor also works).

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

// Fixed tunables (the user-configurable ones live in GSettings; see prefs.js).
const TAP_MAX_MS = 200;                    // touch shorter than this can be a tap
const TWO_FINGER_TAP_MAX_MS = 250;         // two fingers down < this => right click
const CLICK_HOLD_MS = 60;                  // discrete-click press duration
const TAP_MOVE_MAX_PX = 30;                // stage-px movement that cancels a tap
const DRAG_START_DEADZONE_PX = 10;         // ignore landing jitter when a drag engages
const HANDLE_TAP_MAX_PX = 12;              // title-bar movement under this = tap-to-hide
const HOLD_TO_DRAG_MS = 1000;              // (dormant) press-and-hold-to-drag delay
const HOLD_MOVE_TOLERANCE_PX = 20;         // (dormant) movement that cancels press-hold

// Touchpad surface colors; brighter while a drag is active (luminance feedback).
const PAD_BG = '#1a1a1a';
const PAD_BG_DRAG = '#39506e';

// The three controls render as shallow, raised buttons: a subtle top-lighter/
// bottom-darker gradient plus a 1px border. Each state is a [top, bottom, border]
// triple fed to _faceStyle() (control face) or _knobStyle() (slider knob).
const FACE_IDLE     = ['#4a4a4a', '#2b2b2b', '#5c5c5c'];   // resting button
const FACE_ACTIVE   = ['#5f83b4', '#39598e', '#9db4dd'];   // slider engaged
const FACE_PRESSED  = ['#7fb0e6', '#4f82c4', '#c2d6f4'];   // momentary click flash
const FACE_DISABLED = ['#343434', '#292929', '#3d3d3d'];   // locked out by the other slider
const KNOB_IDLE     = ['#727272', '#4d4d4d', '#8c8c8c'];
const KNOB_ACTIVE   = ['#a2bde6', '#7098cf', '#e2e9f4'];
const KNOB_DISABLED = ['#3b3b3b', '#2f2f2f', '#464646'];

const PANEL_WIDTH = 320;
const TOUCHPAD_HEIGHT = 160;         // short & wide, like a real trackpad
const BUTTON_HEIGHT = 46;
const BUTTON_ICON_SIZE = 26;
const BUTTON_OPACITY = 190;          // resting controls, a touch dim
const DISABLED_OPACITY = 90;         // a control locked out by the other slider
const FLASH_MS = 140;                // click-feedback flash duration
const SLIDER_PAD = 4;                // inset of the knob within its track
const GROOVE_H = 10;                 // recessed rail height (the "track" the knob rides)
const SLIDER_KNOB_FRAC = 0.62;       // knob width as a fraction of the track…
const SLIDER_KNOB_MIN = 40;          // …but never narrower than this (icon must fit)

const LOG = '[OnScreenTouchpad]';

const Indicator = GObject.registerClass(
class Indicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.0, 'On-Screen Touchpad', true);   // dontCreateMenu
        this.add_child(new St.Icon({
            icon_name: 'input-touchpad-symbolic',
            style_class: 'system-status-icon',
        }));
        const toggle = () => {
            extension.togglePanel();
            return Clutter.EVENT_STOP;
        };
        this.connect('button-press-event', toggle);
        this.connect('touch-event', (_a, event) => {
            if (event.type() === Clutter.EventType.TOUCH_END)
                return toggle();
            return Clutter.EVENT_PROPAGATE;
        });
    }
});

export default class OnScreenTouchpadExtension extends Extension {
    enable() {
        this._ranges = null;                 // [minx, maxx, miny, maxy]
        this._panelVisible = false;
        this._grabbed = false;               // is the touchscreen currently grabbed
        this._clickReleaseId = 0;
        this._scrollMode = false;            // scroll slide switch: pad drag => wheel
        this._leftHeld = false;              // left slide switch: Left button held down
        this._appliedTransform = null;       // cached display rotation (async, see below)
        this._dbusCancel = new Gio.Cancellable();
        this._resetGesture();

        this._settings = this.getSettings();
        this._loadSettings();
        this._settingsChangedId = this._settings.connect('changed', () => {
            this._loadSettings();
            this._applySizing();
        });

        this._buildPanel();
        this._refreshAppliedTransform();     // async: caches the display rotation
        this._refreshGeometry();
        this._applySizing();
        this._startHelper();

        // Re-map and reposition on rotation / monitor changes.
        this._monitorsChangedId = Main.layoutManager.connect('monitors-changed',
            () => this._onLayoutChanged());
        this._orientationManager = null;
        this._orientationChangedId = 0;
        try {
            const om = global.backend.get_orientation_manager?.();
            if (om) {
                this._orientationManager = om;
                this._orientationChangedId = om.connect('orientation-changed',
                    () => this._onLayoutChanged());
            }
        } catch (e) {
            // no orientation sensor / API
        }

        this._indicator = new Indicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        console.log(`${LOG} enabled`);
    }

    disable() {
        if (this._monitorsChangedId) {
            Main.layoutManager.disconnect(this._monitorsChangedId);
            this._monitorsChangedId = 0;
        }
        if (this._orientationManager && this._orientationChangedId) {
            this._orientationManager.disconnect(this._orientationChangedId);
            this._orientationChangedId = 0;
        }
        this._orientationManager = null;

        if (this._dbusCancel) {
            this._dbusCancel.cancel();
            this._dbusCancel = null;
        }

        if (this._settingsChangedId) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = 0;
        }
        this._settings = null;

        this._cancelClickRelease();
        this._cancelHoldTimer();
        this._cancelFlashes();
        if (this._dragging || this._tapButtonHeld || this._leftHeld)
            this._send('B L 0\n');
        if (this._grabbed)
            this._send('GRAB 0\n');
        this._stopHelper();

        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
        if (this._panel) {
            Main.layoutManager.removeChrome(this._panel);
            this._panel.destroy();
            this._panel = null;
        }
        console.log(`${LOG} disabled`);
    }

    // --- helper subprocess (bidirectional) ---------------------------------
    _startHelper() {
        const path = GLib.build_filenamev([this.path, 'helper', 'onscreen-touchpad-helper']);
        try {
            this._helper = Gio.Subprocess.new(
                ['/usr/bin/env', 'python3', path],
                Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE);
        } catch (e) {
            logError(e, `${LOG} failed to launch helper at ${path}`);
            this._helper = null;
            return;
        }
        this._stdin = this._helper.get_stdin_pipe();
        this._stdout = new Gio.DataInputStream({base_stream: this._helper.get_stdout_pipe()});
        this._cancel = new Gio.Cancellable();
        this._readLine();
    }

    _readLine() {
        this._stdout.read_line_async(GLib.PRIORITY_DEFAULT, this._cancel, (stream, res) => {
            let line;
            try {
                [line] = stream.read_line_finish_utf8(res);
            } catch (e) {
                return;   // cancelled on disable
            }
            if (line === null)
                return;   // helper EOF
            this._onHelperLine(line);
            this._readLine();
        });
    }

    _stopHelper() {
        this._cancel?.cancel();
        this._cancel = null;
        if (this._stdin) {
            try {
                this._stdin.close(null);
            } catch (e) {
                // ignore
            }
            this._stdin = null;
        }
        this._stdout = null;
        if (this._helper) {
            this._helper.force_exit();
            this._helper = null;
        }
    }

    _send(cmd) {
        if (!this._stdin)
            return;
        try {
            this._stdin.write_all(new TextEncoder().encode(cmd), null);
        } catch (e) {
            logError(e, `${LOG} helper write failed`);
            this._stdin = null;
        }
    }

    _onHelperLine(line) {
        const p = line.split(' ');
        if (p[0] === 'R' && p.length === 5) {
            this._ranges = [parseInt(p[1]), parseInt(p[2]), parseInt(p[3]), parseInt(p[4])];
        } else if (p[0] === 'T' && p.length === 4) {
            this._onTouch(parseInt(p[1]), parseInt(p[2]), parseInt(p[3]));
        }
    }

    // --- panel UI ----------------------------------------------------------
    _buildPanel() {
        // reactive so that WHILE IDLE (not grabbed) a tap on the window is
        // delivered by the compositor and re-arms the grab. While grabbed the
        // compositor sees no touch, so these handlers simply never fire.
        this._panel = new St.BoxLayout({
            vertical: true,
            reactive: true,
            style: 'background-color: rgba(30,30,30,0.97); border: 1px solid #666; border-radius: 8px;',
        });
        const rearm = () => {
            if (!this._grabbed) {
                this._setGrab(true);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        };
        this._panel.connect('button-press-event', rearm);
        this._panel.connect('touch-event', (_a, event) => {
            if (event.type() === Clutter.EventType.TOUCH_BEGIN)
                return rearm();
            return Clutter.EVENT_PROPAGATE;
        });

        // Children are non-reactive: while grabbed they're hit-tested from the
        // helper stream; while idle, taps bubble to the panel's re-arm handler.
        this._dragHandle = new St.BoxLayout({x_expand: true, reactive: false,
            style: 'background-color: rgba(70,70,70,0.95); border-radius: 8px 8px 0 0; padding: 8px 10px;'});
        this._dragHandle.add_child(new St.Label({text: 'On-Screen Touchpad  ·  tap here to hide',
            x_expand: true, style: 'color: #eee; font-weight: bold;'}));

        this._touchpadArea = new St.Widget({width: PANEL_WIDTH, height: TOUCHPAD_HEIGHT, reactive: false,
            style: this._padStyle(PAD_BG)});

        // Row: Left slide switch | Scroll slide switch | Right button.
        const bw = Math.floor(PANEL_WIDTH / 3);
        const row = new St.BoxLayout({x_expand: true});
        this._leftButton = this._makeSlider('mouse-left.svg', bw, '0 0 0 8px');
        this._scrollButton = this._makeSlider('scroll.svg', PANEL_WIDTH - 2 * bw, '0');
        this._rightButton = this._makeButton('mouse-right.svg', bw, '0 8px 0 0');
        row.add_child(this._leftButton);
        row.add_child(this._scrollButton);
        row.add_child(this._rightButton);

        this._panel.add_child(this._dragHandle);
        this._panel.add_child(this._touchpadArea);
        this._panel.add_child(row);

        Main.layoutManager.addChrome(this._panel);
        this._panel.hide();

        // Dock flush to the top-right, just below the top bar (work-area top).
        const wa = Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex);
        this._panel.set_position(wa.x + wa.width - PANEL_WIDTH, wa.y);
        // Remember the work area + size the pad currently sits in, so a later
        // rotation can preserve its distance to the nearer screen edge.
        this._placedWA = {x: wa.x, y: wa.y, width: wa.width, height: wa.height};
        this._placedW = PANEL_WIDTH;
        this._placedH = TOUCHPAD_HEIGHT + BUTTON_HEIGHT + 40;
    }

    // A shallow "raised button" face: a subtle top-lighter/bottom-darker vertical
    // gradient plus a 1px border, so the control reads as a physical button.
    _faceStyle(face, radius) {
        const [top, bot, bd] = face;
        return `background-gradient-direction: vertical; ` +
            `background-gradient-start: ${top}; background-gradient-end: ${bot}; ` +
            `border: 1px solid ${bd}; border-radius: ${radius};`;
    }

    // Same raised look for the slider knob (always rounded).
    _knobStyle(on, disabled) {
        const [top, bot, bd] = disabled ? KNOB_DISABLED : on ? KNOB_ACTIVE : KNOB_IDLE;
        return `background-gradient-direction: vertical; ` +
            `background-gradient-start: ${top}; background-gradient-end: ${bot}; ` +
            `border: 1px solid ${bd}; border-radius: 6px;`;
    }

    _makeButton(iconFile, width, borderRadius) {
        const icon = new St.Icon({
            gicon: Gio.icon_new_for_string(GLib.build_filenamev([this.path, 'icons', iconFile])),
            icon_size: BUTTON_ICON_SIZE,
        });
        const btn = new St.Button({
            width, height: BUTTON_HEIGHT,
            reactive: false, can_focus: false, child: icon,
            style: this._faceStyle(FACE_IDLE, borderRadius),
        });
        btn._radius = borderRadius;          // remembered for style toggles
        btn._disabled = false;
        btn._flashId = 0;
        btn.opacity = BUTTON_OPACITY;        // a little dim
        return btn;
    }

    // A slide switch: a track (the full control area) with a knob that sits at
    // the left (off) or right (on). The knob follows the finger while dragging;
    // on release the switch takes the state of whichever half the knob is in.
    _makeSlider(iconFile, width, borderRadius) {
        const track = new St.Widget({
            width, height: BUTTON_HEIGHT,
            reactive: false,
            style: this._faceStyle(FACE_IDLE, borderRadius),
        });
        // Recessed rail down the middle so the knob reads as riding on a track.
        const groove = new St.Widget({
            reactive: false,
            style: 'background-color: rgba(0,0,0,0.5); border-radius: 5px; ' +
                'border-top: 1px solid rgba(0,0,0,0.6); ' +
                'border-bottom: 1px solid rgba(255,255,255,0.12);',
        });
        const icon = new St.Icon({
            gicon: Gio.icon_new_for_string(GLib.build_filenamev([this.path, 'icons', iconFile])),
            icon_size: BUTTON_ICON_SIZE,
        });
        const knob = new St.Bin({
            child: icon,
            style: this._knobStyle(false, false),
        });
        track.add_child(groove);             // behind the knob
        track.add_child(knob);
        track._groove = groove;
        track._knob = knob;
        track._knobX = SLIDER_PAD;
        track._radius = borderRadius;
        track._on = false;
        track._disabled = false;
        track._flashId = 0;
        track.opacity = BUTTON_OPACITY;
        this._seatSlider(track, width);      // sizes knob + rail for this track width
        knob.set_position(SLIDER_PAD, SLIDER_PAD);
        return track;
    }

    // Size a slider's knob and rail for a given track width. The knob takes a big
    // fraction of the track (SLIDER_KNOB_FRAC), so the travel — and thus how far
    // you have to slide to toggle — stays short.
    _seatSlider(slider, trackW) {
        slider._trackW = trackW;
        slider._knobW = Math.max(SLIDER_KNOB_MIN, Math.round(trackW * SLIDER_KNOB_FRAC));
        slider._knob.set_size(slider._knobW, BUTTON_HEIGHT - 2 * SLIDER_PAD);
        slider._groove.set_size(Math.max(0, trackW - 2 * SLIDER_PAD), GROOVE_H);
        slider._groove.set_position(SLIDER_PAD, Math.round((BUTTON_HEIGHT - GROOVE_H) / 2));
    }

    // Snap a slider to a definite on/off/disabled state (knob at an end + colors).
    _styleSlider(slider, on, disabled) {
        slider._on = on;
        slider._disabled = disabled;
        const face = disabled ? FACE_DISABLED : on ? FACE_ACTIVE : FACE_IDLE;
        slider.set_style(this._faceStyle(face, slider._radius));
        slider.opacity = disabled ? DISABLED_OPACITY : on ? 255 : BUTTON_OPACITY;
        const x = on ? (slider._trackW - slider._knobW - SLIDER_PAD) : SLIDER_PAD;
        slider._knobX = x;
        slider._knob.set_position(x, SLIDER_PAD);
        slider._knob.set_style(this._knobStyle(on, disabled));
    }

    _styleButton(btn, pressed, disabled) {
        btn._disabled = disabled;
        const face = disabled ? FACE_DISABLED : pressed ? FACE_PRESSED : FACE_IDLE;
        btn.set_style(this._faceStyle(face, btn._radius));
        btn.opacity = disabled ? DISABLED_OPACITY : BUTTON_OPACITY;
    }

    // Re-apply all three controls' styles from the current state. The two sliders
    // are mutually exclusive: while one is engaged the other two controls are
    // disabled (dimmed + non-interactive).
    _refreshControls() {
        if (!this._leftButton)
            return;
        const leftOn = this._leftHeld;
        const scrollOn = this._scrollMode;
        this._styleSlider(this._leftButton, leftOn, scrollOn);
        this._styleSlider(this._scrollButton, scrollOn, leftOn);
        this._styleButton(this._rightButton, false, leftOn || scrollOn);
    }

    // Momentary color flash for a discrete click (Left tap / Right button).
    _flashControl(actor) {
        if (actor._flashId)
            GLib.source_remove(actor._flashId);
        actor.set_style(this._faceStyle(FACE_PRESSED, actor._radius));
        actor.opacity = 255;
        actor._flashId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FLASH_MS, () => {
            actor._flashId = 0;
            this._refreshControls();     // restore the resting style
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelFlashes() {
        for (const c of [this._leftButton, this._scrollButton, this._rightButton]) {
            if (c && c._flashId) {
                GLib.source_remove(c._flashId);
                c._flashId = 0;
            }
        }
    }

    // Move a slider's knob to follow the finger (stage-x), clamped to its travel.
    _dragSliderTo(slider, sx) {
        const [tx] = slider.get_transformed_position();
        const [tw] = slider.get_transformed_size();
        const W = slider._trackW;
        const kw = slider._knobW;
        let frac = tw > 0 ? (sx - tx) / tw : 0;
        frac = Math.max(0, Math.min(1, frac));
        let x = frac * W - kw / 2;
        x = Math.max(SLIDER_PAD, Math.min(W - kw - SLIDER_PAD, x));
        slider._knobX = x;
        slider._knob.set_position(x, SLIDER_PAD);
    }

    // Is the knob past the midpoint of the track (=> switch should be on)?
    _sliderPastMid(slider) {
        return (slider._knobX + slider._knobW / 2) > slider._trackW / 2;
    }

    // Left slide switch: hold the Left mouse button down while engaged. The pad
    // then drags; the button stays down until the switch is slid back off.
    _setLeftHeld(on) {
        if (on !== this._leftHeld) {
            this._leftHeld = on;
            this._send(`B L ${on ? 1 : 0}\n`);
            this._setDragFeedback(on);
        }
        this._refreshControls();
    }

    // Scroll slide switch: while engaged, a single-finger pad drag scrolls.
    _setScrollMode(on) {
        this._scrollMode = on;
        this._refreshControls();
    }

    togglePanel() {
        this._panelVisible = !this._panelVisible;
        this._panel.visible = this._panelVisible;
        if (!this._panelVisible && this._scrollMode)
            this._setScrollMode(false);    // reset scroll switch on hide
        // Showing the pad arms it; hiding releases (which also resets the left
        // switch and its held button).
        this._setGrab(this._panelVisible);
    }

    // Grab (arm) or release (idle) the touchscreen. While armed the pad drives
    // the pointer; while idle, touches pass through to the desktop and a tap on
    // the pad re-arms it.
    _setGrab(on) {
        if (on === this._grabbed)
            return;
        this._grabbed = on;
        if (on) {
            this._refreshGeometry();
            this._resetGesture();
            this._send('GRAB 1\n');
        } else {
            this._cancelClickRelease();
            this._cancelHoldTimer();
            // Release the left switch so its held button never sticks while idle.
            if (this._leftHeld)
                this._setLeftHeld(false);
            if (this._dragging || this._tapButtonHeld)
                this._send('B L 0\n');
            if (this._dragging)
                this._setDragFeedback(false);
            this._dragging = false;
            this._tapButtonHeld = false;
            this._dragCandidate = false;
            this._send('GRAB 0\n');
        }
    }

    // --- geometry & rotation ------------------------------------------------
    // The grabbed touchscreen reports coords in the panel's NATIVE (landscape)
    // orientation; the display may be rotated. Cache the monitor + rotation and
    // apply the transform so touch maps to the rotated screen.
    _refreshGeometry() {
        this._monitor = Main.layoutManager.primaryMonitor;
        this._transform = this._computeTransform();
    }

    _computeTransform() {
        // Prefer the display's ACTUALLY-APPLIED transform. The orientation
        // manager only tracks the accelerometer, which agrees with the screen
        // just when auto-rotate is on; a manual rotation decouples them and left
        // the pad mapping wrong. Mutter's applied transform is authoritative for
        // both, and its rotation values match the cases below (LEFT_UP => 90,
        // BOTTOM_UP => 180, RIGHT_UP => 270), so the calibrated mapping stands.
        if (this._appliedTransform !== null)
            return this._appliedTransform;
        // Fallbacks until the async read lands / if DisplayConfig is unavailable:
        // accelerometer, then aspect.
        try {
            const om = global.backend.get_orientation_manager?.();
            if (om?.get_orientation) {
                const o = om.get_orientation();
                switch (o) {
                case Meta.Orientation.NORMAL:    return 0;
                case Meta.Orientation.LEFT_UP:   return 90;
                case Meta.Orientation.BOTTOM_UP: return 180;
                case Meta.Orientation.RIGHT_UP:  return 270;
                }
            }
        } catch (e) {
            // no orientation sensor / API — fall back to aspect
        }
        return (this._monitor && this._monitor.height > this._monitor.width) ? 90 : 0;
    }

    // Read the display's applied transform from Mutter's DisplayConfig and cache
    // it. MUST be async: this extension runs inside the gnome-shell process that
    // *hosts* DisplayConfig, so a synchronous call would block the compositor's
    // main loop waiting on a reply only that same loop can produce — a self-
    // deadlock that freezes the UI until the DBus timeout. On a real change it
    // re-applies geometry so a rotate-while-open still re-maps.
    _refreshAppliedTransform() {
        Gio.DBus.session.call(
            'org.gnome.Mutter.DisplayConfig',
            '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig',
            'GetCurrentState',
            null, null, Gio.DBusCallFlags.NONE, -1, this._dbusCancel,
            (bus, res) => {
                let reply;
                try {
                    reply = bus.call_finish(res);
                } catch (e) {
                    return;   // cancelled on disable, or DisplayConfig missing
                }
                const t = this._parseTransform(reply);
                if (t === null || t === this._appliedTransform)
                    return;
                this._appliedTransform = t;
                // Re-map + re-size with the corrected rotation (not via
                // _onLayoutChanged, which would re-issue this call).
                this._refreshGeometry();
                this._applySizing();
            });
    }

    // Pull the primary logical monitor's transform (degrees 0/90/180/270) out of
    // a DisplayConfig GetCurrentState reply. Returns null if it can't be read.
    _parseTransform(reply) {
        try {
            // reply = (serial, monitors, logical_monitors, props); each logical
            // monitor is (x, y, scale, transform, primary, monitors, props).
            const logical = reply.get_child_value(2);
            const n = logical.n_children();
            let chosen = -1, first = -1;
            for (let i = 0; i < n; i++) {
                const lm = logical.get_child_value(i);
                const t = lm.get_child_value(3).get_uint32();
                if (first < 0)
                    first = t;
                if (lm.get_child_value(4).get_boolean()) {
                    chosen = t;
                    break;
                }
            }
            const t = chosen >= 0 ? chosen : first;
            if (t >= 0) {
                // 0..3 = 0/90/180/270; 4..7 add a flip we ignore (keep rotation).
                switch (t & 3) {
                case 0: return 0;
                case 1: return 90;
                case 2: return 180;
                case 3: return 270;
                }
            }
        } catch (e) {
            // malformed reply — caller falls back.
        }
        return null;
    }

    // Device (native-landscape) coords -> current logical stage coords.
    _mapPoint(dx, dy) {
        const m = this._monitor;
        const [minx, maxx, miny, maxy] = this._ranges;
        const nx = (dx - minx) / (maxx - minx);
        const ny = (dy - miny) / (maxy - miny);
        let u, v;
        switch (this._transform) {
        case 90:  u = 1 - ny; v = nx;     break;   // corrected empirically (LEFT_UP)
        case 180: u = 1 - nx; v = 1 - ny; break;   // unverified
        case 270: u = ny;     v = 1 - nx; break;   // unverified
        default:  u = nx;     v = ny;     break;   // 0 = landscape (verified)
        }
        return [m.x + u * m.width, m.y + v * m.height];
    }

    _loadSettings() {
        const s = this._settings;
        this._landscapeWPct = s.get_int('landscape-width-percent');
        this._landscapeHPct = s.get_int('landscape-height-percent');
        this._portraitWPct = s.get_int('portrait-width-percent');
        this._portraitHPct = s.get_int('portrait-height-percent');
        this._doubleTapDragMs = s.get_int('double-tap-drag-ms');
        this._twoFingerRightClick = s.get_boolean('two-finger-right-click');
        this._pointerSpeed = s.get_double('pointer-speed');
        this._scrollStep = s.get_int('scroll-step-px');
        this._naturalV = s.get_boolean('natural-scroll-vertical');
        this._naturalH = s.get_boolean('natural-scroll-horizontal');
    }

    // Resize the panel per the current orientation's width/height percentages.
    _applySizing() {
        if (!this._panel)
            return;
        const portrait = this._transform === 90 || this._transform === 270 ||
            (this._monitor && this._monitor.height > this._monitor.width);
        const wPct = portrait ? this._portraitWPct : this._landscapeWPct;
        const hPct = portrait ? this._portraitHPct : this._landscapeHPct;
        const w = Math.max(120, Math.round(PANEL_WIDTH * wPct / 100));
        const padH = Math.max(60, Math.round(TOUCHPAD_HEIGHT * hPct / 100));
        const bw = Math.floor(w / 3);
        this._touchpadArea.set_size(w, padH);
        this._leftButton.set_size(bw, BUTTON_HEIGHT);
        this._scrollButton.set_size(w - 2 * bw, BUTTON_HEIGHT);
        this._rightButton.set_size(bw, BUTTON_HEIGHT);
        // Re-seat each slider's knob + rail for its new track width, then restyle.
        this._seatSlider(this._leftButton, bw);
        this._seatSlider(this._scrollButton, w - 2 * bw);
        this._refreshControls();
        this._curW = w;
        this._curH = 40 + padH + BUTTON_HEIGHT;   // handle + pad + buttons (approx)
        this._repositionIntoView();
    }

    _onLayoutChanged() {
        this._refreshAppliedTransform();   // async; re-applies again if it changed
        this._refreshGeometry();
        this._applySizing();
    }

    // Reposition into the (possibly rotated / resized) work area, preserving the
    // pad's distance to whichever edge it's nearer: docked toward the right edge,
    // it keeps the same right gap; toward the left, the same left gap (and the
    // analogous top/bottom, since a rotation swaps that axis too). Then clamp so
    // it always stays fully on screen.
    _repositionIntoView() {
        if (!this._panel)
            return;
        const wa = Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex);
        const w = this._curW || this._panel.width || PANEL_WIDTH;
        const h = this._curH || this._panel.height || (TOUCHPAD_HEIGHT + BUTTON_HEIGHT + 40);
        let x = this._panel.x;
        let y = this._panel.y;
        const old = this._placedWA;
        if (old) {
            const oldW = this._placedW || w;
            const oldH = this._placedH || h;
            // Horizontal: keep the gap to the nearer of the left/right edges.
            const leftGap = this._panel.x - old.x;
            const rightGap = (old.x + old.width) - (this._panel.x + oldW);
            x = rightGap < leftGap
                ? wa.x + wa.width - w - rightGap    // nearer right: same right gap
                : wa.x + leftGap;                   // nearer left: same left gap
            // Vertical: keep the gap to the nearer of the top/bottom edges.
            const topGap = this._panel.y - old.y;
            const bottomGap = (old.y + old.height) - (this._panel.y + oldH);
            y = bottomGap < topGap
                ? wa.y + wa.height - h - bottomGap
                : wa.y + topGap;
        }
        x = Math.max(wa.x, Math.min(x, wa.x + wa.width - w));
        y = Math.max(wa.y, Math.min(y, wa.y + wa.height - h));
        this._panel.set_position(Math.round(x), Math.round(y));
        // Record what we placed it in, so the next rotation measures from here.
        this._placedWA = {x: wa.x, y: wa.y, width: wa.width, height: wa.height};
        this._placedW = w;
        this._placedH = h;
    }

    _inActor(actor, sx, sy) {
        const [ax, ay] = actor.get_transformed_position();
        const [aw, ah] = actor.get_transformed_size();
        return sx >= ax && sx < ax + aw && sy >= ay && sy < ay + ah;
    }

    _hitTest(sx, sy) {
        if (this._inActor(this._touchpadArea, sx, sy)) return 'pad';
        if (this._inActor(this._leftButton, sx, sy)) return 'lbtn';
        if (this._inActor(this._scrollButton, sx, sy)) return 'scroll';
        if (this._inActor(this._rightButton, sx, sy)) return 'rbtn';
        if (this._inActor(this._dragHandle, sx, sy)) return 'handle';
        return 'outside';
    }

    // --- injection ---------------------------------------------------------
    _emitClick(button) {
        this._send(`B ${button} 1\n`);
        this._cancelClickRelease();
        this._clickReleaseId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CLICK_HOLD_MS, () => {
            this._clickReleaseId = 0;
            this._send(`B ${button} 0\n`);
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelClickRelease() {
        if (this._clickReleaseId) {
            GLib.source_remove(this._clickReleaseId);
            this._clickReleaseId = 0;
        }
    }

    _padStyle(bg) {
        return `background-color: ${bg}; border-top: 1px solid #444; border-bottom: 1px solid #444;`;
    }

    // Brighten the pad surface while a drag is active (visual feedback).
    _setDragFeedback(on) {
        if (this._touchpadArea)
            this._touchpadArea.set_style(this._padStyle(on ? PAD_BG_DRAG : PAD_BG));
    }

    // Press-and-hold: if a single finger stays roughly still for HOLD_TO_DRAG_MS,
    // start a drag (button down) with surface feedback.
    _startHoldTimer() {
        this._cancelHoldTimer();
        this._holdTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOLD_TO_DRAG_MS, () => {
            this._holdTimerId = 0;
            if (this._grabbed && this._prevN === 1 && !this._dragging && !this._dragCandidate &&
                this._movedPx <= HOLD_MOVE_TOLERANCE_PX) {
                this._dragging = true;
                this._checkForClick = false;
                this._send('B L 1\n');
                this._setDragFeedback(true);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelHoldTimer() {
        if (this._holdTimerId) {
            GLib.source_remove(this._holdTimerId);
            this._holdTimerId = 0;
        }
    }

    // Emit wheel from stage movement (used by scroll mode and, formerly, two
    // fingers). Updates the per-axis baseline as thresholds are crossed.
    _scrollFromDelta(sx, sy) {
        const step = this._scrollStep;
        let h = 0, v = 0;
        const ddx = sx - this._wheelPrevSX;
        const ddy = sy - this._wheelPrevSY;
        if (Math.abs(ddx) > step) {
            h = Math.trunc(ddx / step);
            this._wheelPrevSX = sx;
        }
        if (Math.abs(ddy) > step) {
            v = Math.trunc(ddy / step);
            this._wheelPrevSY = sy;
        }
        if (!this._naturalV)
            v = -v;                 // default: finger down => content down
        if (this._naturalH)
            h = -h;                 // default: finger right => wheel right
        if (h !== 0 || v !== 0) {
            this._send(`W ${h} ${v}\n`);
            return true;
        }
        return false;
    }

    // --- gesture state machine ---------------------------------------------
    _resetGesture() {
        this._prevN = 0;
        this._target = null;
        this._prevSX = 0;                    // previous touch position, stage px
        this._prevSY = 0;
        this._touchStartUs = 0;
        this._movedPx = 0;
        this._checkForClick = false;
        this._dragging = false;              // committed drag: button held + moving
        this._tapButtonHeld = false;         // a tap's button is down, release deferred
        this._dragCandidate = false;         // 2nd touch during tap-lock; drag-vs-double-tap TBD
        this._dragAnchorSX = 0;
        this._dragAnchorSY = 0;
        this._twoFingerStartUs = 0;
        this._twoFingerScrolled = false;
        this._wheelBaselineValid = false;
        this._wheelPrevSX = 0;
        this._wheelPrevSY = 0;
        this._cancelHoldTimer();
        this._handleStartSX = 0;
        this._handleStartSY = 0;
        this._panelStartX = 0;
        this._panelStartY = 0;
        this._handleMoved = 0;
        this._sliderStartSX = 0;
        this._sliderStartSY = 0;
        this._sliderMoved = 0;
        this._sliderTouchStartUs = 0;
    }

    _onTouch(n, dx, dy) {
        if (!this._ranges || !this._monitor || !this._grabbed)
            return;
        const now = GLib.get_monotonic_time();
        const [sx, sy] = this._mapPoint(dx, dy);
        const prevN = this._prevN;

        if (prevN === 0 && n >= 1)
            this._onDown(dx, dy, sx, sy, now);
        else if (n >= 1)
            this._onMove(prevN, n, dx, dy, sx, sy, now);

        if (n === 0 && prevN >= 1) {
            this._onUp(now);
            this._target = null;
        }
        this._prevN = n;
    }

    _onDown(dx, dy, sx, sy, now) {
        this._target = this._hitTest(sx, sy);
        switch (this._target) {
        case 'pad':
            this._prevSX = sx;
            this._prevSY = sy;
            this._touchStartUs = now;
            this._movedPx = 0;
            this._checkForClick = true;
            if (this._scrollMode) {
                this._wheelPrevSX = sx;   // scroll baseline
                this._wheelPrevSY = sy;
            } else if (this._leftHeld) {
                // Left button already held by the switch; this pad touch drags.
                // The button stays down (no release on lift).
            } else if (this._tapButtonHeld) {
                // Second touch during the tap-lock window: the button is still
                // down from the tap. Keep it down; this touch's behavior decides
                // whether it's a drag (it moves) or a double-tap (quick lift).
                this._cancelClickRelease();
                this._dragCandidate = true;
                this._dragAnchorSX = sx;
                this._dragAnchorSY = sy;
            }
            break;
        case 'lbtn':
        case 'scroll': {
            const slider = this._target === 'lbtn' ? this._leftButton : this._scrollButton;
            // Locked out by the other engaged slider: ignore the touch entirely.
            if (slider._disabled) {
                this._target = null;
                break;
            }
            // Slide switch: remember where the touch started. Behavior (tap-click
            // vs. slide-to-toggle) is decided on release; the knob follows the
            // finger in _onMove.
            this._sliderStartSX = sx;
            this._sliderStartSY = sy;
            this._sliderMoved = 0;
            this._sliderTouchStartUs = now;
            break;
        }
        case 'rbtn':
            if (this._rightButton._disabled) {
                this._target = null;
                break;
            }
            this._emitClick('R');
            this._flashControl(this._rightButton);
            break;
        case 'handle':
            this._handleStartSX = sx;
            this._handleStartSY = sy;
            this._panelStartX = this._panel.x;
            this._panelStartY = this._panel.y;
            this._handleMoved = 0;
            break;
        case 'outside':
            // Touch landed off the pad => idle it so this and subsequent
            // touches go to the desktop. (This boundary tap is consumed.)
            this._setGrab(false);
            break;
        }
    }

    _onMove(prevN, n, dx, dy, sx, sy, now) {
        if (this._target === 'pad') {
            if (n === 1) {
                // Finger count just changed to 1 (e.g. lifted one of two): the
                // "primary" finger switched, so re-baseline to avoid a jump.
                if (prevN !== 1) {
                    this._prevSX = sx;
                    this._prevSY = sy;
                    return;
                }
                // Scroll mode: single-finger drag => wheel, never cursor motion.
                if (this._scrollMode) {
                    this._scrollFromDelta(sx, sy);
                    return;
                }
                // Work in stage px so motion follows the screen regardless of
                // rotation (the transform is baked into sx,sy by _mapPoint).
                const ddx = sx - this._prevSX;
                const ddy = sy - this._prevSY;
                this._movedPx += Math.abs(ddx) + Math.abs(ddy);
                if (this._movedPx > TAP_MOVE_MAX_PX)
                    this._checkForClick = false;
                if (this._movedPx > HOLD_MOVE_TOLERANCE_PX)
                    this._cancelHoldTimer();   // moved too much: not a press-hold
                // Second touch after a tap: commit to a drag once it actually
                // moves (the tap's button is already held, so this is one
                // continuous press => a clean drag, never a double-click). Until
                // it moves, keep the cursor anchored where the tap landed.
                if (this._dragCandidate) {
                    if (Math.abs(sx - this._dragAnchorSX) + Math.abs(sy - this._dragAnchorSY) < DRAG_START_DEADZONE_PX) {
                        this._prevSX = sx;
                        this._prevSY = sy;
                        return;
                    }
                    this._dragCandidate = false;
                    this._dragging = true;
                    this._tapButtonHeld = false;    // the held button is now the drag
                    this._setDragFeedback(true);
                }
                const mx = Math.round(ddx * this._pointerSpeed);
                const my = Math.round(ddy * this._pointerSpeed);
                if (mx !== 0 || my !== 0)
                    this._send(`M ${mx} ${my}\n`);
                this._prevSX = sx;
                this._prevSY = sy;
            } else if (n === 2) {
                if (prevN === 1) {
                    this._twoFingerStartUs = now;
                    this._twoFingerScrolled = false;
                    this._wheelBaselineValid = false;
                    this._checkForClick = false;
                    this._cancelHoldTimer();
                    // Two fingers is scroll/right-click, not a left drag: drop
                    // any held tap button so it doesn't stick down.
                    if (this._tapButtonHeld || this._dragCandidate || this._dragging) {
                        this._cancelClickRelease();
                        this._send('B L 0\n');
                        this._tapButtonHeld = false;
                        this._dragCandidate = false;
                        if (this._dragging)
                            this._setDragFeedback(false);
                        this._dragging = false;
                    }
                }
                // Two-finger scroll on both axes (rarely fires on this device).
                if (!this._wheelBaselineValid) {
                    this._wheelPrevSX = sx;
                    this._wheelPrevSY = sy;
                    this._wheelBaselineValid = true;
                } else if (this._scrollFromDelta(sx, sy)) {
                    this._twoFingerScrolled = true;
                }
                this._prevSX = sx;
                this._prevSY = sy;
            }
        } else if (this._target === 'handle') {
            this._handleMoved += Math.abs(sx - this._handleStartSX) + Math.abs(sy - this._handleStartSY);
            this._panel.set_position(
                Math.round(this._panelStartX + (sx - this._handleStartSX)),
                Math.round(this._panelStartY + (sy - this._handleStartSY)));
        } else if ((this._target === 'lbtn' || this._target === 'scroll') && n === 1) {
            this._sliderMoved = Math.abs(sx - this._sliderStartSX) + Math.abs(sy - this._sliderStartSY);
            // Only start dragging the knob once it's clearly a slide, so a plain
            // tap doesn't visibly jump the knob before snapping back.
            if (this._sliderMoved > 8) {
                const slider = this._target === 'lbtn' ? this._leftButton : this._scrollButton;
                this._dragSliderTo(slider, sx);
            }
        }
    }

    _onUp(now) {
        this._cancelHoldTimer();
        if (this._target === 'lbtn' || this._target === 'scroll') {
            const slider = this._target === 'lbtn' ? this._leftButton : this._scrollButton;
            const tap = this._sliderMoved <= TAP_MOVE_MAX_PX &&
                (now - this._sliderTouchStartUs) < TAP_MAX_MS * 1000;
            if (tap) {
                // Quick tap, no slide: snap the knob back (state unchanged). The
                // Left switch also fires a normal left click (with a color flash)
                // — but only when it's off, so we never release the button it's
                // deliberately holding.
                this._refreshControls();
                if (this._target === 'lbtn' && !slider._on) {
                    this._emitClick('L');
                    this._flashControl(slider);
                }
            } else {
                // Slid: the switch takes the state of the half the knob ended in.
                const on = this._sliderPastMid(slider);
                if (this._target === 'lbtn')
                    this._setLeftHeld(on);
                else
                    this._setScrollMode(on);
            }
            return;
        }
        if (this._target === 'pad' && this._leftHeld) {
            // Left button held by the switch: this pad touch was a drag, not a
            // click, and the button stays down. Nothing to release here.
            this._checkForClick = false;
            this._dragCandidate = false;
            return;
        }
        if (this._target === 'pad' && this._scrollMode) {
            // Scroll mode: pad touches scroll (in _onMove); never click.
            this._checkForClick = false;
            return;
        }
        if (this._target === 'pad') {
            if (this._dragging) {
                this._send('B L 0\n');
                this._dragging = false;
                this._setDragFeedback(false);
            } else if (this._dragCandidate) {
                // Second touch lifted without moving => it was a double-tap. The
                // tap button is still down: release it (finishes click 1) then
                // emit a full second click, for a real double-click.
                this._dragCandidate = false;
                this._tapButtonHeld = false;
                this._cancelClickRelease();
                this._send('B L 0\n');
                this._emitClick('L');
            } else if (this._twoFingerRightClick && this._twoFingerStartUs > 0 && !this._twoFingerScrolled &&
                       (now - this._twoFingerStartUs) < TWO_FINGER_TAP_MAX_MS * 1000) {
                this._emitClick('R');
            } else if (this._checkForClick && (now - this._touchStartUs) < TAP_MAX_MS * 1000) {
                // Plain tap: press now, DEFER the release (tap-and-drag lock). A
                // follow-up touch becomes a held drag or a double-click; if none
                // arrives, the timer completes it as a single click.
                this._send('B L 1\n');
                this._tapButtonHeld = true;
                this._cancelClickRelease();
                this._clickReleaseId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._doubleTapDragMs, () => {
                    this._clickReleaseId = 0;
                    this._tapButtonHeld = false;
                    this._send('B L 0\n');
                    return GLib.SOURCE_REMOVE;
                });
            }
            this._checkForClick = false;
            this._twoFingerStartUs = 0;
            this._wheelBaselineValid = false;
        } else if (this._target === 'handle') {
            if (this._handleMoved < HANDLE_TAP_MAX_PX)
                this.togglePanel();   // tapped the title bar => hide
        }
    }
}
