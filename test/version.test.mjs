/*
 * Follow Manager — a Sauce for Zwift mod.
 * Copyright (C) 2026 Paul Curtis
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The version the window shows is the mod's (control.mjs VERSION), kept equal to manifest.json and package.json
 * (npm version runs scripts/sync-version.mjs). control.mjs imports Sauce's common.mjs, so it's read as text.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = f => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

test('the shown version = the manifest\'s = the package\'s', () => {
    const shown = /export const VERSION = '([^']+)'/.exec(read('pages/control.mjs'))?.[1];
    assert.equal(shown, JSON.parse(read('manifest.json')).version);
    assert.equal(shown, JSON.parse(read('package.json')).version);
});

test('no Sentry call: Sauce refuses it for mods', () => {
    assert.doesNotMatch(read('pages/control.mjs'), /enableSentry\s*\(/);
});

test('the standard mod window: frameless, on top, with Sauce\'s title bar and its close button', () => {
    const w = JSON.parse(read('manifest.json')).windows[0];
    assert.equal(w.frame, undefined);
    assert.equal(w.overlay, true);
    const html = read('pages/control.html');
    assert.match(html, /<div id="titlebar">/, "hidden until a right-click, as in the other mods");
    assert.match(html, /class="button close electron-only"/);
});
