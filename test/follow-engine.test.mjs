/*
 * Follow Manager — a Sauce for Zwift mod.
 * Copyright (C) 2026 Paul Curtis
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Headless unit tests for the pure follow engine. No Sauce/Common; mock rpc + fake clock.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
    computeSets, verify, selectForRemoval, runBatch, createSyncMonitor, ZWIFT_FOLLOW_LIMIT,
} from '../pages/follow-engine.mjs';

const A = id => ({id, athlete: {sanitizedFullname: `A${id}`}});

test('computeSets: followBack, oneWay, mutual', () => {
    const following = [A(1), A(2), A(3)];       // you follow 1,2,3
    const followers = [A(2), A(3), A(4), A(5)]; // 2,3,4,5 follow you
    const s = computeSets(following, followers);
    assert.deepEqual(s.followBack.map(x => x.id), [4, 5]); // follow you, not followed back
    assert.deepEqual(s.oneWay.map(x => x.id), [1]);        // you follow, no follow back
    assert.equal(s.mutualCount, 2);                        // 2 and 3
    assert.equal(s.followingCount, 3);
    assert.equal(s.followersCount, 4);
});

test('computeSets: empty and de-dupes ids into counts', () => {
    const s = computeSets([], []);
    assert.deepEqual(s.followBack, []);
    assert.deepEqual(s.oneWay, []);
    assert.equal(s.mutualCount, 0);
    // accepts bare-number and {athleteId} shapes
    const s2 = computeSets([1, {athleteId: 2}], [{athleteId: 2}, 3]);
    assert.deepEqual(s2.followBack.map(x => x.athleteId ?? x), [3]);
    assert.deepEqual(s2.oneWay.map(x => x), [1]);
});

test('verify: syncGap = sync lag (NOT phantoms) + quota', () => {
    const v = verify({expectedFollowing: 4987, expectedFollowers: 5000,
                      followingLen: 4950, followersLen: 5000});
    assert.equal(v.syncGapFollowing, 37);
    assert.equal(v.hasFollowingSyncGap, true);
    assert.equal(v.syncGapFollowers, 0);
    assert.equal(v.hasFollowersSyncGap, false);
    assert.equal(v.effectiveFollowing, 4987);
    assert.equal(v.slotsLeft, ZWIFT_FOLLOW_LIMIT - 4987);
    assert.equal(v.overLimit, false);
    assert.equal(v.hiddenSlots, null);           // not at limit -> unknowable
});

test('verify: no expected value provided -> nulls, quota from actual', () => {
    const v = verify({expectedFollowing: '', expectedFollowers: null,
                      followingLen: 100, followersLen: 200});
    assert.equal(v.syncGapFollowing, null);
    assert.equal(v.hasFollowingSyncGap, false);
    assert.equal(v.effectiveFollowing, 100);
    assert.equal(v.slotsLeft, ZWIFT_FOLLOW_LIMIT - 100);
    assert.equal(v.hiddenSlots, null);
});

test('verify: atLimit derives hidden-slot count from the cap', () => {
    // At the cap but Zwift only shows 4987 following -> 13 slots hidden by pending requests.
    const v = verify({expectedFollowing: 4987, followingLen: 4987, atLimit: true});
    assert.equal(v.atLimit, true);
    assert.equal(v.hiddenSlots, 13);
    // A full/over-count visible list means nothing is hidden — you're just genuinely full.
    const full = verify({expectedFollowing: 5000, followingLen: 5000, atLimit: true});
    assert.equal(full.hiddenSlots, 0);
    const over = verify({expectedFollowing: 5010, followingLen: 5010, atLimit: true});
    assert.equal(over.hiddenSlots, 0);
    // hiddenSlots falls back to the enumerated length when no expected count is entered.
    const noExpected = verify({expectedFollowing: '', followingLen: 4990, atLimit: true});
    assert.equal(noExpected.hiddenSlots, 10);
});

test('createSyncMonitor: matches immediately when both lengths already >= expected', () => {
    const m = createSyncMonitor({expectedFollowing: 4987, expectedFollowers: 5000});
    const r = m.observe({followingLen: 4987, followersLen: 5001, now: 0});
    assert.equal(r.status, 'matched');
    assert.equal(r.matchedFollowing, true);
    assert.equal(r.matchedFollowers, true);      // 5001 >= 5000 (overshoot still matches)
    assert.equal(r.remainingFollowing, 0);
    assert.equal(r.remainingFollowers, 0);
});

test('createSyncMonitor: stays syncing while a length climbs; stall timer resets on change', () => {
    const m = createSyncMonitor({expectedFollowing: 100, expectedFollowers: 100, stallMs: 60000});
    assert.equal(m.observe({followingLen: 10, followersLen: 10, now: 0}).status, 'syncing');
    // 50s later, still climbing -> syncing, and the change resets the stall baseline
    let r = m.observe({followingLen: 40, followersLen: 40, now: 50000});
    assert.equal(r.status, 'syncing');
    assert.equal(r.sinceChangeMs, 0);
    assert.equal(r.remainingFollowing, 60);
    // 55s after THAT change with no movement -> still under the 60s window
    assert.equal(m.observe({followingLen: 40, followersLen: 40, now: 105000}).status, 'syncing');
});

test('createSyncMonitor: gives up (stalled) after stallMs of no change without matching', () => {
    const m = createSyncMonitor({expectedFollowing: 100, expectedFollowers: 100, stallMs: 60000});
    m.observe({followingLen: 40, followersLen: 40, now: 0});      // baseline
    // unchanged right up to the deadline -> not yet stalled
    assert.equal(m.observe({followingLen: 40, followersLen: 40, now: 59999}).status, 'syncing');
    // at/after the deadline with no change and no match -> give up
    assert.equal(m.observe({followingLen: 40, followersLen: 40, now: 60000}).status, 'stalled');
});

test('createSyncMonitor: a change just before the deadline resets the timer', () => {
    const m = createSyncMonitor({expectedFollowing: 100, expectedFollowers: 100, stallMs: 60000});
    m.observe({followingLen: 40, followersLen: 40, now: 0});
    // change at 59s pushes the baseline forward
    assert.equal(m.observe({followingLen: 41, followersLen: 40, now: 59000}).status, 'syncing');
    // 59s after that change is still within the window
    assert.equal(m.observe({followingLen: 41, followersLen: 40, now: 118000}).status, 'syncing');
    // 60s after that change -> stalled
    assert.equal(m.observe({followingLen: 41, followersLen: 40, now: 119000}).status, 'stalled');
});

test('createSyncMonitor: single-field target matches on that field alone', () => {
    const m = createSyncMonitor({expectedFollowing: 50, expectedFollowers: ''});
    assert.equal(m.observe({followingLen: 20, followersLen: 0, now: 0}).status, 'syncing');
    const r = m.observe({followingLen: 50, followersLen: 0, now: 1000});
    assert.equal(r.status, 'matched');           // followers has no target, so it's ignored
    assert.equal(r.remainingFollowers, null);
});

test('createSyncMonitor: no target provided never matches (stalls once quiet)', () => {
    const m = createSyncMonitor({expectedFollowing: '', expectedFollowers: null, stallMs: 60000});
    assert.equal(m.observe({followingLen: 100, followersLen: 200, now: 0}).status, 'syncing');
    assert.equal(m.observe({followingLen: 100, followersLen: 200, now: 60000}).status, 'stalled');
});

test('selectForRemoval: N and select-all with clamping', () => {
    const pool = [A(1), A(2), A(3), A(4)];
    assert.deepEqual(selectForRemoval(pool, {count: 2}).map(x => x.id), [1, 2]);
    assert.deepEqual(selectForRemoval(pool, {count: 99}).map(x => x.id), [1, 2, 3, 4]);
    assert.deepEqual(selectForRemoval(pool, {count: -5}).map(x => x.id), []);
    assert.deepEqual(selectForRemoval(pool, {all: true}).map(x => x.id), [1, 2, 3, 4]);
});

test('runBatch: sequential, throttled, captures follow-requests', async () => {
    const calls = [];
    const sleeps = [];
    const fakeSleep = ms => { sleeps.push(ms); return Promise.resolve(); };
    const action = id => {
        calls.push(id);
        return Promise.resolve({following: true, followRequest: id === 2});
    };
    const progress = [];
    const r = await runBatch([1, 2, 3], action, {
        delayMs: 600, sleep: fakeSleep, onProgress: p => progress.push(p.done),
    });
    assert.deepEqual(calls, [1, 2, 3]);          // sequential, in order
    assert.equal(r.ok, 3);
    assert.equal(r.failed, 0);
    assert.deepEqual(r.requested, [2]);          // pending request captured
    assert.deepEqual(sleeps, [600, 600]);        // throttle between items, none after last
    assert.deepEqual(progress, [1, 2, 3]);
});

test('runBatch: chunked — pauses chunkDelayMs after every chunkSize items', async () => {
    const sleeps = [];
    const fakeSleep = ms => { sleeps.push(ms); return Promise.resolve(); };
    const pauses = [];
    const ids = [1, 2, 3, 4, 5, 6, 7];          // 7 items, chunks of 3 -> pause after #3 and #6
    const r = await runBatch(ids, () => Promise.resolve({}), {
        delayMs: 100, chunkSize: 3, chunkDelayMs: 5000, sleep: fakeSleep,
        onChunkPause: p => pauses.push(p),
    });
    assert.equal(r.ok, 7);
    // between-item = 100 within a chunk; 5000 at each chunk boundary; none after the last item
    assert.deepEqual(sleeps, [100, 100, 5000, 100, 100, 5000]);
    assert.deepEqual(pauses.map(p => p.done), [3, 6]);
    assert.deepEqual(pauses.map(p => p.remaining), [4, 1]);
    assert.equal(pauses[0].delayMs, 5000);
});

test('runBatch: chunk boundary on the last item does not add a trailing pause', async () => {
    const sleeps = [];
    const fakeSleep = ms => { sleeps.push(ms); return Promise.resolve(); };
    const r = await runBatch([1, 2, 3, 4, 5, 6], () => Promise.resolve({}), {
        delayMs: 100, chunkSize: 3, chunkDelayMs: 5000, sleep: fakeSleep,
    });
    assert.equal(r.done, 6);
    // pause after #3 only; #6 is the last item so no pause follows it
    assert.deepEqual(sleeps, [100, 100, 5000, 100, 100]);
});

test('runBatch: per-item errors are captured, run continues', async () => {
    const action = id => id === 2 ?
        Promise.reject(new Error('429 rate limited')) :
        Promise.resolve({following: true});
    const r = await runBatch([1, 2, 3], action, {delayMs: 0});
    assert.equal(r.ok, 2);
    assert.equal(r.failed, 1);
    assert.equal(r.done, 3);
    assert.equal(r.errors.length, 1);
    assert.equal(r.errors[0].id, 2);
    assert.match(r.errors[0].message, /429/);
});

test('runBatch: shouldStop aborts cleanly between items', async () => {
    let n = 0;
    const action = () => { n++; return Promise.resolve({}); };
    const r = await runBatch([1, 2, 3, 4], action, {
        delayMs: 0, shouldStop: () => n >= 2,
    });
    assert.equal(r.aborted, true);
    assert.equal(r.ok, 2);
    assert.equal(n, 2);
});

test('runBatch: pre-aborted signal does nothing', async () => {
    const ac = new AbortController();
    ac.abort();
    let n = 0;
    const r = await runBatch([1, 2], () => { n++; return Promise.resolve({}); },
        {delayMs: 0, signal: ac.signal});
    assert.equal(n, 0);
    assert.equal(r.aborted, true);
    assert.equal(r.done, 0);
});
