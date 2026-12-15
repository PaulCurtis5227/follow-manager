/*
 * Follow Manager — a Sauce for Zwift mod.
 * Copyright (C) 2026 Paul Curtis
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of the
 * GNU General Public License as published by the Free Software Foundation, either version 3 of the
 * License, or (at your option) any later version. This program is distributed WITHOUT ANY WARRANTY;
 * see the GNU General Public License <https://www.gnu.org/licenses/> for details.
 *
 * Control window: reads the follow lists via host RPCs, renders verification + the two action
 * lists, and drives the throttled batch runner from follow-engine.mjs. All set math / batching
 * logic lives in follow-engine.mjs (unit-tested); this file is DOM wiring only.
 */
import * as Common from '/pages/src/common.mjs';
import {computeSets, verify, selectForRemoval, runBatch, createSyncMonitor,
    ZWIFT_FOLLOW_LIMIT} from './follow-engine.mjs';

// 0.2.0: no Sentry error logging: Sauce refuses it for mods ("Please don't use sentry error logging in a mod")
export const VERSION = '0.2.0';   // the mod's own (rpc.getVersion is Sauce's); test/version.test.mjs keeps it = manifest

// 0.2.0 (the user: "I don't think we need a settings for it"): the batch pacing is fixed, and bulk actions always ask
export const BATCH = {delayMs: 600, chunkSize: 10, chunkDelayMs: 5000};

const MAX_RENDER = 800;          // cap DOM rows; batches still act on the full set
const BLANK_AVATAR = '/pages/images/blankavatar.png';
const SYNC_POLL_MS = 2000;       // how often to re-read Sauce's cached lists while syncing
const SYNC_STALL_MS = 60000;     // give up if the cached lists go this long unchanged w/o matching

const SETTINGS_DEFAULTS = {
    expectedFollowing: '',
    expectedFollowers: '',
    atLimit: false,
    pruneTarget: 0,
    pruneAll: false,
    prunePoolAll: false,
};
const settings = Common.settingsStore.get(null, SETTINGS_DEFAULTS);
// get(null, def) only seeds `def` when NOTHING was ever saved for this window; once any setting is
// persisted it returns the stored blob verbatim, without merging in keys added in later versions.
// Backfill those so keys added later aren't left undefined.
for (const [k, v] of Object.entries(SETTINGS_DEFAULTS)) {
    if (settings[k] === undefined) {
        settings[k] = v;
    }
}

// ---- module state -------------------------------------------------------------------------------
let following = [];       // [{id, athlete}] — people you follow
let followers = [];       // [{id, athlete}] — people who follow you
let sets = computeSets([], []);
let followBackList = [];   // working copy (user can exclude rows)
let prunePool = [];        // working copy of the prune candidate pool
let pruneSelected = [];    // subset of prunePool chosen for removal
let running = false;
let abortController = null;
let runLabel = 'Working…';        // base progress label, restored after each chunk pause
// Sync state machine: 'idle' (fresh open, lists shown as 0) -> 'syncing' (polling Sauce's cached
// lists toward the counts you entered) -> 'synced' (reached them) or 'stalled' (gave up after
// SYNC_STALL_MS of no change). Action lists/buttons stay gated until synced or stalled.
let syncState = 'idle';
let syncMonitor = null;           // createSyncMonitor() instance for the active sync
let syncTimer = null;             // setTimeout handle for the poll loop
let lastSync = null;              // last observe() result, for the status line

const $ = sel => document.querySelector(sel);
const el = {};

// ---- helpers ------------------------------------------------------------------------------------
function idOf(x) {
    return x == null ? null : Number(x.id != null ? x.id : x.athleteId);
}

function nameOf(entry) {
    const a = entry.athlete || {};
    return a.sanitizedFullname || a.fullname || (a.name && a.name.join(' ')) || `ID ${idOf(entry)}`;
}

function rowHtml(entry) {
    const id = idOf(entry);
    const a = entry.athlete || {};
    const avatar = a.avatar || BLANK_AVATAR;
    return `<li class="fm-row" data-id="${id}">` +
        `<img class="av" src="${avatar}" onerror="this.src='${BLANK_AVATAR}'"/>` +
        `<span class="nm">${Common.sanitize(nameOf(entry))}</span>` +
        `<span class="id">${id}</span>` +
        `<a class="rm" title="Remove from this list" data-id="${id}"><ms>close</ms></a>` +
        `</li>`;
}

function renderList(container, overflowEl, entries) {
    const shown = entries.slice(0, MAX_RENDER);
    container.innerHTML = shown.map(rowHtml).join('');
    overflowEl.textContent = entries.length > MAX_RENDER ?
        `Showing ${MAX_RENDER} of ${entries.length}. Actions still apply to all ${entries.length}.` : '';
}

function log(msg, cls) {
    const li = document.createElement('li');
    if (cls) {
        li.className = cls;
    }
    const now = new Date();
    const t = now.toTimeString().slice(0, 8);
    li.innerHTML = `<span class="t">${t}</span>${Common.sanitize(msg)}`;
    el.log.prepend(li);
}

// ---- rendering ----------------------------------------------------------------------------------
function renderSummary() {
    el.summary.innerHTML = [
        ['Following', sets.followingCount],
        ['Followers', sets.followersCount],
        ['Mutual', sets.mutualCount],
        ['One-way follows', sets.oneWay.length],
        ['Not followed back', sets.followBack.length],
    ].map(([k, v]) => `<span class="stat">${k}: <b>${v}</b></span>`).join('');
}

function renderVerify() {
    const v = verify({
        expectedFollowing: settings.expectedFollowing,
        expectedFollowers: settings.expectedFollowers,
        followingLen: following.length,
        followersLen: followers.length,
        atLimit: settings.atLimit,
    });
    // Quota gauge
    el.quotaNow.textContent = v.effectiveFollowing.toLocaleString();
    const pct = v.atLimit ? 100 : Math.min(100, (v.effectiveFollowing / ZWIFT_FOLLOW_LIMIT) * 100);
    el.quotaFill.style.width = pct + '%';
    const nearLimit = v.atLimit || v.overLimit || v.slotsLeft <= 50;
    el.quotaFill.classList.toggle('warn', nearLimit);
    if (v.atLimit) {
        el.quotaSlots.textContent = `At the ${ZWIFT_FOLLOW_LIMIT.toLocaleString()} limit`;
    } else if (v.overLimit) {
        el.quotaSlots.textContent =
            `${(-v.slotsLeft).toLocaleString()} OVER the ${ZWIFT_FOLLOW_LIMIT.toLocaleString()} limit`;
    } else {
        // "up to": hidden pending requests, if any, silently reduce the real number available.
        el.quotaSlots.textContent = `up to ${v.slotsLeft.toLocaleString()} slots left`;
    }

    // Banner. Sync progress/lag lives in the dedicated sync status line (renderSyncStatus); this
    // banner is only for the at-limit / phantom-slot story.
    const parts = [];
    // At-limit takes priority: this is the only reliable signal of hidden/phantom slots.
    if (v.atLimit) {
        if (v.hiddenSlots > 0) {
            parts.push(`<div class="warn-box">⚠ You're at Zwift's ` +
                `${ZWIFT_FOLLOW_LIMIT.toLocaleString()} follow limit, but this mod only sees you ` +
                `following <b>${v.effectiveFollowing.toLocaleString()}</b> people. So about ` +
                `<span class="big">${v.hiddenSlots.toLocaleString()}</span> slots are taken by ` +
                `<b>hidden pending follow requests</b> that were never accepted. Those can't be ` +
                `listed or cancelled from here — <b>unfollow visible people below</b> to free real ` +
                `slots before you can follow anyone new.</div>`);
        } else {
            parts.push(`<div class="warn-box">⚠ You're at Zwift's ` +
                `${ZWIFT_FOLLOW_LIMIT.toLocaleString()} follow limit. Unfollow someone (or wait for ` +
                `a pending request to be accepted/rejected) before you can follow anyone new.</div>`);
        }
    }
    // First-run hint when nothing else to show.
    if (parts.length === 0 && v.expectedFollowing == null && v.expectedFollowers == null) {
        parts.push(`<div class="note-box">Phantom (un-accepted) follow requests still count toward ` +
            `your ${ZWIFT_FOLLOW_LIMIT.toLocaleString()} limit but are invisible everywhere. If ` +
            `Zwift is refusing new follows, tick the box above to see how many slots are hidden.</div>`);
    }
    el.verifyBanner.innerHTML = parts.join('');
}

function rebuildDerived() {
    sets = computeSets(following, followers);
    followBackList = sets.followBack.slice();
    prunePool = (settings.prunePoolAll ? following.slice() : sets.oneWay.slice());
    recomputePruneSelection();
}

function recomputePruneSelection() {
    pruneSelected = selectForRemoval(prunePool, {
        count: Number(settings.pruneTarget) || 0,
        all: !!settings.pruneAll,
    });
}

function renderFollowBack() {
    el.fbNote.textContent = `${followBackList.length} to follow`;
    el.btnFollowAll.textContent = `Follow all (${followBackList.length})`;
    el.btnFollowAll.disabled = running || !isSynced() || followBackList.length === 0;
    renderList(el.followBackList, el.fbOverflow, followBackList);
}

function renderPrune() {
    const poolLabel = settings.prunePoolAll ? 'all following' : 'one-way follows';
    el.prNote.textContent = `${pruneSelected.length} selected of ${prunePool.length} (${poolLabel})`;
    el.btnUnfollow.textContent = `Unfollow selected (${pruneSelected.length})`;
    el.btnUnfollow.disabled = running || !isSynced() || pruneSelected.length === 0;
    renderList(el.pruneList, el.prOverflow, pruneSelected);
}

// Reflect the sync state in the #syncStatus line and the Sync/Refresh buttons.
function renderSyncStatus() {
    const s = el.syncStatus;
    const b = el.btnSync;
    s.className = 'sync-status';
    b.classList.remove('primary', 'danger');
    if (syncState === 'syncing') {
        b.textContent = '■ Cancel';
        b.classList.add('danger');
        b.disabled = false;
        s.classList.add('syncing');
        s.textContent = syncProgressText();
    } else {
        b.classList.add('primary');
        if (syncState === 'synced') {
            b.textContent = '↻ Sync again';
            s.classList.add('matched');
            s.textContent = `✓ Synced — ${following.length.toLocaleString()} following, ` +
                `${followers.length.toLocaleString()} followers.`;
        } else if (syncState === 'stalled') {
            b.textContent = '↻ Sync again';
            s.classList.add('stalled');
            s.textContent = `⚠ Sync gave up — Sauce stopped syncing before reaching your counts ` +
                `(following ${following.length.toLocaleString()}, followers ` +
                `${followers.length.toLocaleString()}). Working with partial lists — some people ` +
                `may be missing. Sync again to retry.`;
        } else {                    // idle
            b.textContent = '↻ Sync';
            s.textContent = 'Enter your counts above, then press Sync to load your lists.';
        }
        b.disabled = running || (syncState === 'idle' && !hasSyncTarget());
    }
    el.btnRefresh.disabled = refreshDisabled();
}

function syncProgressText() {
    const fLen = lastSync ? lastSync.followingLen : following.length;
    const rLen = lastSync ? lastSync.followersLen : followers.length;
    const part = (label, len, exp) => exp !== '' && exp != null ?
        `${label} ${Number(len).toLocaleString()} / ${Number(exp).toLocaleString()}` :
        `${label} ${Number(len).toLocaleString()}`;
    return `Syncing… ${part('following', fLen, settings.expectedFollowing)} · ` +
        `${part('followers', rLen, settings.expectedFollowers)} (waiting for Sauce)`;
}

function renderAll() {
    renderSummary();
    renderVerify();
    renderSyncStatus();
    renderFollowBack();
    renderPrune();
}

// ---- data loading -------------------------------------------------------------------------------
// Pull Sauce's current cached follow lists into the module state. Cheap (in-memory on the host);
// the lists only grow as Sauce's background metadata sync runs — there's no force-sync RPC.
async function pullLists() {
    const [fg, fr] = await Promise.all([
        Common.rpc.getFollowingAthletes(),
        Common.rpc.getFollowerAthletes(),
    ]);
    following = Array.isArray(fg) ? fg.filter(x => idOf(x) != null) : [];
    followers = Array.isArray(fr) ? fr.filter(x => idOf(x) != null) : [];
}

// Refresh button: a plain re-pull of the cached lists (used after a sync, e.g. following a batch).
async function loadAndRender() {
    el.btnRefresh.disabled = true;
    try {
        await pullLists();
        rebuildDerived();
        renderAll();
        log(`Loaded ${following.length} following, ${followers.length} followers.`);
    } catch (e) {
        log(`Failed to load follow lists: ${e.message || e}`, 'err');
    } finally {
        el.btnRefresh.disabled = refreshDisabled();
    }
}

// ---- sync flow ----------------------------------------------------------------------------------
function isSynced() {
    return syncState === 'synced' || syncState === 'stalled';
}

function refreshDisabled() {
    return running || !isSynced();      // Refresh only makes sense once we've synced at least once
}

function hasSyncTarget() {
    const ok = v => v !== '' && v != null && Number.isFinite(Number(v));
    return ok(settings.expectedFollowing) || ok(settings.expectedFollowers);
}

// Kick off (or restart) a sync: poll the cached lists until they reach the counts you entered.
function startSync() {
    if (syncState === 'syncing') {
        return;
    }
    if (!hasSyncTarget()) {
        log('Enter your Following and/or Followers count from Zwift first, then Sync.', 'err');
        return;
    }
    syncMonitor = createSyncMonitor({
        expectedFollowing: settings.expectedFollowing,
        expectedFollowers: settings.expectedFollowers,
        stallMs: SYNC_STALL_MS,
    });
    syncState = 'syncing';
    lastSync = null;
    renderAll();                    // gates action buttons, updates Refresh/Sync
    log('Sync started — waiting for Sauce to reach your counts…');
    pollSync();                     // immediate first poll; it schedules the rest
}

function cancelSync() {
    clearTimeout(syncTimer);
    syncTimer = null;
    syncMonitor = null;
    syncState = 'idle';
    renderAll();
    log('Sync cancelled.');
}

async function pollSync() {
    if (syncState !== 'syncing') {
        return;
    }
    try {
        await pullLists();
    } catch (e) {
        log(`Sync poll failed: ${e.message || e}`, 'err');
    }
    if (syncState !== 'syncing') {
        return;                     // cancelled while the fetch was in flight
    }
    lastSync = syncMonitor.observe({
        followingLen: following.length,
        followersLen: followers.length,
        now: Date.now(),
    });
    // Live-update the visible numbers while we wait.
    renderSummary();
    renderVerify();
    renderSyncStatus();
    if (lastSync.status === 'matched') {
        finishSync('synced');
    } else if (lastSync.status === 'stalled') {
        finishSync('stalled');
    } else {
        syncTimer = setTimeout(pollSync, SYNC_POLL_MS);
    }
}

function finishSync(state) {
    clearTimeout(syncTimer);
    syncTimer = null;
    syncMonitor = null;
    syncState = state;
    rebuildDerived();
    renderAll();
    if (state === 'synced') {
        log(`Synced: ${following.length} following, ${followers.length} followers.`, 'ok');
    } else {
        log(`Sync gave up — Sauce's cached lists stopped changing for ` +
            `${Math.round(SYNC_STALL_MS / 1000)}s before reaching your counts. Working with ` +
            `${following.length} following, ${followers.length} followers (some may be missing).`,
            'err');
    }
}

// ---- batch actions ------------------------------------------------------------------------------
function setRunning(on, label) {
    running = on;
    runLabel = label || 'Working…';
    el.progressBox.classList.toggle('hidden', !on);
    el.progressLabel.textContent = runLabel;
    el.btnRefresh.disabled = refreshDisabled();
    el.btnSync.disabled = on;              // don't let a re-sync start mid-batch
    // action buttons re-enabled by their renderers
    renderFollowBack();
    renderPrune();
}

function updateProgress(p) {
    const pct = p.total ? (p.done / p.total) * 100 : 0;
    el.progressFill.style.width = pct + '%';
    el.progressLabel.textContent = runLabel;   // clears any "Pausing…" label once we resume
    el.progressText.textContent =
        `${p.done} / ${p.total}  ·  ${p.ok} ok  ·  ${p.failed} failed`;
}

// Shown while the runner waits between chunks (Zwift only accepts ~10 new follows at a time).
function onChunkPause(p) {
    const secs = Math.round(p.delayMs / 1000);
    el.progressLabel.textContent =
        `Pausing ${secs}s… (${p.done} done, ${p.remaining} to go)`;
}

// Common runBatch options for both bulk actions: per-item throttle + chunked pauses + abort.
function batchOpts() {
    return {
        ...BATCH,
        signal: abortController.signal,
        onProgress: updateProgress,
        onChunkPause,
    };
}

async function runFollowBack() {
    if (running || !followBackList.length) {
        return;
    }
    const ids = followBackList.map(idOf);
    if (!window.confirm(`Follow ${ids.length} athlete(s)? This changes your real Zwift account.`)) {
        return;
    }
    abortController = new AbortController();
    setRunning(true, `Following ${ids.length}…`);
    updateProgress({done: 0, total: ids.length, ok: 0, failed: 0});
    const result = await runBatch(ids, id => Common.rpc.setFollowing(id), batchOpts());
    // Optimistic local update: move successfully-followed people into `following`.
    const errored = new Set(result.errors.map(e => e.id));
    const followerById = new Map(followers.map(x => [idOf(x), x]));
    for (const id of ids) {
        if (!errored.has(id) && !result.aborted) {
            const src = followerById.get(id);
            following.push(src ? {id, athlete: src.athlete} : {id});
        }
    }
    finishRun('Followed', result);
}

async function runUnfollow() {
    if (running || !pruneSelected.length) {
        return;
    }
    const ids = pruneSelected.map(idOf);
    if (!window.confirm(`Unfollow ${ids.length} athlete(s)? This changes your real Zwift account.`)) {
        return;
    }
    abortController = new AbortController();
    setRunning(true, `Unfollowing ${ids.length}…`);
    updateProgress({done: 0, total: ids.length, ok: 0, failed: 0});
    const result = await runBatch(ids, id => Common.rpc.setNotFollowing(id), batchOpts());
    const errored = new Set(result.errors.map(e => e.id));
    const removed = new Set(ids.filter(id => !errored.has(id)));
    following = following.filter(x => !removed.has(idOf(x)));
    finishRun('Unfollowed', result);
}

function finishRun(verb, result) {
    setRunning(false);
    abortController = null;
    rebuildDerived();
    renderAll();
    const cls = result.failed ? 'err' : 'ok';
    let msg = `${verb} ${result.ok}` + (result.failed ? `, ${result.failed} failed` : '') +
        (result.aborted ? ' (stopped early)' : '') + '.';
    if (result.requested.length) {
        msg += ` ${result.requested.length} became pending follow-request(s).`;
    }
    log(msg, cls);
    // 0.2.0 (the user: "The adds don't resolve quickly, presumably because those riders need to acknowledge the
    // request"): say so after every follow run, flagged requests or not
    if (verb === 'Followed' && result.ok) {
        log('Follows can wait for the rider to accept: your Following number in Zwift, and these lists after a ' +
            'Sync, change only once they do.', 'info');
    }
    for (const e of result.errors.slice(0, 10)) {
        log(`  failed ${e.id}: ${e.message}`, 'err');
    }
    if (result.errors.length > 10) {
        log(`  …and ${result.errors.length - 10} more errors.`, 'err');
    }
}

// ---- input binding ------------------------------------------------------------------------------
function bindNumber(input, key, after) {
    input.value = settings[key] ?? '';
    input.addEventListener('input', () => {
        const val = input.value === '' ? '' : Number(input.value);
        settings[key] = val;                 // keep local copy authoritative for the callbacks below
        Common.settingsStore.set(key, val);
        if (after) {
            after();
        }
    });
}

function bindCheckbox(input, key, after) {
    input.checked = !!settings[key];
    input.addEventListener('change', () => {
        settings[key] = input.checked;
        Common.settingsStore.set(key, input.checked);
        if (after) {
            after();
        }
    });
}

// ---- list row removal (event delegation) --------------------------------------------------------
function wireRemoval(container, onRemove) {
    container.addEventListener('click', ev => {
        const rm = ev.target.closest('.rm');
        if (!rm) {
            return;
        }
        onRemove(Number(rm.dataset.id));
    });
}

// ---- main ---------------------------------------------------------------------------------------
export async function main() {
    Common.initInteractionListeners && Common.initInteractionListeners();
    for (const id of ['appVersion', 'btnRefresh', 'quotaNow', 'quotaFill', 'quotaSlots', 'quotaLimit',
        'expFollowing', 'expFollowers', 'atLimit', 'btnSync', 'syncStatus', 'verifyBanner', 'summary',
        'progressBox', 'progressLabel', 'progressFill', 'progressText', 'btnStop', 'fbNote',
        'btnFollowAll', 'followBackList', 'fbOverflow', 'prNote', 'pruneTarget', 'pruneAll',
        'prunePoolAll', 'btnUnfollow', 'pruneList', 'prOverflow', 'log']) {
        el[id] = document.getElementById(id);
    }
    el.quotaLimit.textContent = ZWIFT_FOLLOW_LIMIT;

    el.appVersion.textContent = `v${VERSION}`;

    // Bindings. The expected counts are the sync target, so re-render the sync status too (the Sync
    // button enables once at least one is entered).
    const onExpectedChange = () => { renderVerify(); renderSyncStatus(); };
    bindNumber(el.expFollowing, 'expectedFollowing', onExpectedChange);
    bindNumber(el.expFollowers, 'expectedFollowers', onExpectedChange);
    bindCheckbox(el.atLimit, 'atLimit', renderVerify);
    bindNumber(el.pruneTarget, 'pruneTarget', () => { recomputePruneSelection(); renderPrune(); });
    bindCheckbox(el.pruneAll, 'pruneAll', () => { recomputePruneSelection(); renderPrune(); });
    bindCheckbox(el.prunePoolAll, 'prunePoolAll', () => { rebuildDerived(); renderPrune(); });

    // Buttons
    el.btnRefresh.addEventListener('click', loadAndRender);
    el.btnSync.addEventListener('click', () => {
        if (syncState === 'syncing') {
            cancelSync();
        } else {
            startSync();
        }
    });
    el.btnFollowAll.addEventListener('click', runFollowBack);
    el.btnUnfollow.addEventListener('click', runUnfollow);
    el.btnStop.addEventListener('click', () => {
        if (abortController) {
            abortController.abort();
            el.progressLabel.textContent = 'Stopping…';
        }
    });

    // Row removal
    wireRemoval(el.followBackList, id => {
        followBackList = followBackList.filter(x => idOf(x) !== id);
        renderFollowBack();
    });
    wireRemoval(el.pruneList, id => {
        // Remove from the pool entirely so recompute won't re-add it.
        prunePool = prunePool.filter(x => idOf(x) !== id);
        recomputePruneSelection();
        renderPrune();
    });

    // Start idle: lists show 0 until the user enters their counts and presses Sync. Sauce syncs the
    // follow lists on its own schedule, so auto-loading here would act on partial data.
    rebuildDerived();
    renderAll();
}
