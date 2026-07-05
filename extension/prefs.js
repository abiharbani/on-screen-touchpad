import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class OnScreenTouchpadPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage();

        // --- Layout ---------------------------------------------------------
        const layout = new Adw.PreferencesGroup({
            title: 'Layout',
            description: 'Size as a percentage of the base size, per orientation.',
        });
        this._spin(layout, settings, 'landscape-width-percent', 'Landscape width', '%', 25, 300, 5, 0);
        this._spin(layout, settings, 'landscape-height-percent', 'Landscape height', '%', 25, 300, 5, 0);
        this._spin(layout, settings, 'portrait-width-percent', 'Portrait width', '%', 25, 300, 5, 0);
        this._spin(layout, settings, 'portrait-height-percent', 'Portrait height', '%', 25, 300, 5, 0);
        page.add(layout);

        // --- Behavior -------------------------------------------------------
        const behavior = new Adw.PreferencesGroup({title: 'Behavior'});
        this._spin(behavior, settings, 'double-tap-drag-ms',
            'Double-tap-to-drag delay', 'ms to wait for the second tap', 100, 1500, 10, 0);
        this._switch(behavior, settings, 'two-finger-right-click',
            'Two-finger tap = right click', 'Unreliable on this touchscreen; off by default');
        page.add(behavior);

        // --- Pointer --------------------------------------------------------
        const pointer = new Adw.PreferencesGroup({title: 'Pointer'});
        this._spin(pointer, settings, 'pointer-speed',
            'Pointer speed', 'cursor travel multiplier', 0.5, 10.0, 0.5, 1);
        page.add(pointer);

        // --- Scroll ---------------------------------------------------------
        const scroll = new Adw.PreferencesGroup({title: 'Scroll'});
        this._spin(scroll, settings, 'scroll-step-px',
            'Scroll step', 'pixels of finger travel per wheel tick (smaller = faster)', 5, 100, 5, 0);
        this._switch(scroll, settings, 'natural-scroll-vertical',
            'Natural vertical scroll', 'Reverse the vertical scroll direction');
        this._switch(scroll, settings, 'natural-scroll-horizontal',
            'Natural horizontal scroll', 'Reverse the horizontal scroll direction');
        page.add(scroll);

        window.add(page);
    }

    _spin(group, settings, key, title, subtitle, lower, upper, step, digits) {
        const adj = new Gtk.Adjustment({
            lower, upper,
            step_increment: step,
            page_increment: step * 2,
        });
        const row = new Adw.SpinRow({title, subtitle, adjustment: adj, digits});
        if (digits > 0) {
            adj.set_value(settings.get_double(key));
            row.connect('notify::value', () => {
                const v = row.get_value();
                if (settings.get_double(key) !== v)
                    settings.set_double(key, v);
            });
            settings.connect(`changed::${key}`, () => adj.set_value(settings.get_double(key)));
        } else {
            adj.set_value(settings.get_int(key));
            row.connect('notify::value', () => {
                const v = Math.round(row.get_value());
                if (settings.get_int(key) !== v)
                    settings.set_int(key, v);
            });
            settings.connect(`changed::${key}`, () => adj.set_value(settings.get_int(key)));
        }
        group.add(row);
        return row;
    }

    _switch(group, settings, key, title, subtitle) {
        const row = new Adw.SwitchRow({title, subtitle});
        group.add(row);
        settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }
}
