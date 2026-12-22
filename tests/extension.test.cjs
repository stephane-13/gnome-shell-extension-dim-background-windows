const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const filename = path.join(__dirname, '..', 'extension.js');
const source = fs.readFileSync(filename, 'utf8');

class Signals {
    constructor() {
        this.handlers = new Map();
        this.nextId = 1;
    }

    connect(name, callback) {
        const id = this.nextId++;
        this.handlers.set(id, {name, callback});
        return id;
    }

    disconnect(id) {
        assert.ok(this.handlers.delete(id), `Unknown signal handler ${id}`);
    }

    emit(name, ...args) {
        for (const handler of [...this.handlers.values()]) {
            if (handler.name === name)
                handler.callback(...args);
        }
    }

    count(name) {
        return [...this.handlers.values()].filter(handler => handler.name === name).length;
    }
}

class Settings extends Signals {
    constructor() {
        super();
        this.values = new Map([
            ['dimming-enabled', true],
            ['target-monitor', 'all'],
            ['dim-always-on-top', true],
            ['dim-maximized', true],
            ['dim-tiled', true],
            ['dim-background', false],
            ['dimming-exclude-regex', ''],
        ]);
    }

    get_boolean(name) {
        return this.values.get(name) ?? false;
    }

    get_string(name) {
        return this.values.get(name) ?? '';
    }

    get_double(name) {
        return this.values.get(name) ?? 0.8;
    }

    set_boolean(name, value) {
        this.values.set(name, value);
    }

    change(name, value) {
        this.values.set(name, value);
        this.emit(`changed::${name}`);
    }
}

class Effect {
    constructor() {
        this.actor = null;
        this.disposals = 0;
        this.uniforms = new Map();
    }

    set_uniform_value(name, value) {
        this.uniforms.set(name, value);
    }

    get_actor() {
        return this.actor;
    }

    run_dispose() {
        assert.equal(this.actor, null);
        this.disposals++;
    }
}

class Actor extends Signals {
    constructor() {
        super();
        this.effects = new Map();
    }

    get_meta_window() {
        return this.metaWindow;
    }

    get_effect(name) {
        return this.effects.get(name);
    }

    add_effect_with_name(name, effect) {
        assert.equal(this.effects.has(name), false);
        this.effects.set(name, effect);
        effect.actor = this;
    }

    remove_effect_by_name(name) {
        const effect = this.effects.get(name);
        assert.ok(effect);
        this.effects.delete(name);
        effect.actor = null;
    }

    destroy() {
        this.emit('destroy', this);
        if (this.effects.has('dim')) {
            const effect = this.effects.get('dim');
            this.remove_effect_by_name('dim');
            effect.run_dispose();
        }
    }
}

async function setup() {
    const settings = new Settings();
    const overview = new Signals();
    const display = new Signals();
    display.get_tab_list = () => [];
    const windows = [];
    const background = new Actor();
    const backgroundGroup = {get_children: () => [background]};
    const main = {
        overview,
        wm: {addKeybinding() {}, removeKeybinding() {}},
        layoutManager: {
            monitors: [],
            _backgroundGroup: backgroundGroup,
        },
    };
    const context = vm.createContext({
        global: {display, get_window_actors: () => windows},
    });
    const mocks = {
        'gi://Meta': {
            KeyBindingFlags: {NONE: 0},
            WindowType: {NORMAL: 0, DIALOG: 1, MODAL_DIALOG: 2},
        },
        'gi://GObject': {registerClass: (_options, effect) => effect},
        'resource:///org/gnome/shell/ui/main.js': main,
        'gi://Shell': {ActionMode: {ALL: 0}},
        'gi://Clutter': {ShaderEffect: Effect},
        'gi://Cogl': {},
        'resource:///org/gnome/shell/misc/config.js': {PACKAGE_VERSION: '51'},
        'resource:///org/gnome/shell/extensions/extension.js': {
            Extension: class {
                constructor(settings) {
                    this.testSettings = settings;
                }

                getSettings() {
                    return this.testSettings;
                }
            },
            gettext: text => text,
        },
        'gi://Gio': {Settings},
    };
    for (const specifier of Object.keys(mocks).filter(name => name.startsWith('gi://')))
        mocks[specifier].default = mocks[specifier];
    const module = new vm.SourceTextModule(source, {context, identifier: filename});
    await module.link(specifier => {
        const mock = mocks[specifier];
        assert.ok(mock, `Unexpected import ${specifier}`);
        const names = Object.keys(mock);
        return new vm.SyntheticModule(names, function () {
            for (const name of names)
                this.setExport(name, mock[name]);
        }, {context});
    });
    await module.evaluate();
    return {extension: new module.namespace.default(settings), settings, windows, background};
}

test('focus cycles reuse the effect and disconnect both brightness style handlers', async () => {
    const {extension, settings} = await setup();
    extension.enable();
    const window = new Actor();
    extension.interfaceSettings.values.set('color-scheme', 'prefer-dark');
    settings.change('brightness-dark-style-override', true);

    for (let i = 0; i < 3; i++) {
        extension._enable_window_dimming(window);
        const effect = window._effect;
        assert.equal(settings.count('changed::brightness-night-light'), 1);
        assert.equal(settings.count('changed::brightness-dark-style'), 1);
        assert.equal(settings.count('changed::saturation-dark-style'), 1);
        assert.equal(extension.gnomeSettings.count('changed::night-light-enabled'), 1);
        assert.equal(extension.interfaceSettings.count('changed::color-scheme'), 1);
        settings.change('brightness-dark-style', 0.5);
        assert.equal(effect.uniforms.get('brightness'), 0.5 - 1e-6);
        extension._disable_window_dimming(window);
        assert.equal(window.get_effect('dim'), undefined);
        assert.equal(window._effect, effect);
        assert.equal(effect.disposals, 0);
        settings.change('brightness-dark-style', 0.3);
        assert.equal(effect.uniforms.get('brightness'), 0.5 - 1e-6);
        assert.equal(settings.count('changed::brightness-night-light'), 0);
        assert.equal(settings.count('changed::brightness-dark-style'), 0);
        assert.equal(settings.count('changed::saturation-dark-style'), 0);
        assert.equal(extension.gnomeSettings.handlers.size, 0);
        assert.equal(extension.interfaceSettings.handlers.size, 0);
        assert.equal(window.count('destroy'), 1);
    }
    extension.disable();
    assert.equal(window._effect, undefined);
    assert.equal(window.count('destroy'), 0);
});

test('destroying actors disposes detached effects and releases attached effects', async () => {
    const {extension, settings} = await setup();
    extension.enable();
    const detached = new Actor();
    const attached = new Actor();
    extension._enable_window_dimming(detached);
    extension._enable_window_dimming(attached);
    const detachedEffect = detached._effect;
    const attachedEffect = attached._effect;
    extension._disable_window_dimming(detached);
    detached.destroy();
    attached.destroy();
    assert.equal(detachedEffect.disposals, 1);
    assert.equal(attachedEffect.disposals, 1);
    assert.equal(detached._effect, undefined);
    assert.equal(attached._effect, undefined);
    assert.equal(extension._dimmed_actors.size, 0);
    assert.equal(settings.count('changed::brightness-night-light'), 0);
    assert.equal(settings.count('changed::brightness-dark-style'), 0);
    extension.disable();
});

test('disabling releases background and window effects, including detached ones', async () => {
    const {extension, settings, background} = await setup();
    extension.enable();
    const window = new Actor();
    extension._enable_window_dimming(window);
    extension._enable_window_dimming(background);
    const windowEffect = window._effect;
    const backgroundEffect = background._effect;
    extension._disable_window_dimming(window);
    extension.disable();
    assert.equal(windowEffect.disposals, 1);
    assert.equal(backgroundEffect.disposals, 1);
    assert.equal(window._effect, undefined);
    assert.equal(background._effect, undefined);
    assert.equal(background.get_effect('dim'), undefined);
    assert.equal(background.count('destroy'), 0);
    assert.equal(settings.count('changed::brightness-night-light'), 0);
    assert.equal(settings.count('changed::brightness-dark-style'), 0);
});

test('a window that stops being dimmable releases its active effect', async () => {
    const {extension, windows} = await setup();
    extension.enable();
    const window = new Actor();
    window.metaWindow = {get_title: () => 'test', get_window_type: () => 3};
    windows.push(window);
    extension._enable_window_dimming(window);
    const effect = window._effect;
    extension._process_windows();
    assert.equal(window.get_effect('dim'), undefined);
    assert.equal(window._effect, effect);
    assert.equal(effect.disposals, 0);
    extension.disable();
    assert.equal(effect.disposals, 1);
});
