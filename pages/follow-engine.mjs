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
 * Pure, DOM-free logic for the mod. No dependency on Common/Sauce so it is unit-testable headless
 * with a mock rpc and a fake clock. control.mjs wires this to the UI and the host RPCs.
 */

export const ZWIFT_FOLLOW_LIMIT = 5000;

/* Normalize a list entry to a numeric id. Accepts {id}, {athleteId}, or a bare number. */
function entryId(x) {
    if (x == null) {
        return null;
    }
    if (typeof x === 'number') {
        return x;
    }
    const id = x.id != null ? x.id : x.athleteId;
    return id == null ? null : Number(id);
}

/*
 * Compute the actionable sets from the two enumerated lists.
 *   following: [{id, athlete}]  — people YOU follow
 *   followers: [{id, athlete}]  — people who follow YOU
 * Returns:
 *   followBack  — followers you do NOT follow back (candidates to follow)
 *   oneWay      — people you follow who do NOT follow you back (default prune pool)
 *   mutualCount — count of reciprocated follows
 *   followingCount / followersCount — enumerated list lengths
 * Order of the input lists is preserved in the outputs.
 */
export function computeSets(following = [], followers = []) {
    const followingIds = new Set();
    for (const x of following) {
        const id = entryId(x);
        if (id != null) {
            followingIds.add(id);
        }
    }
    const followerIds = new Set();
    for (const x of followers) {
        const id = entryId(x);
        if (id != null) {
            followerIds.add(id);
        }
    }
    const followBack = followers.filter(x => {
        const id = entryId(x);
        return id != null && !followingIds.has(id);
    });
    const oneWay = following.filter(x => {
        const id = entryId(x);
        return id != null && !followerIds.has(id);
    });
    let mutualCount = 0;
    for (const id of followingIds) {
        if (followerIds.has(id)) {
            mutualCount++;
        }
    }
    return {
        followingIds,
        followerIds,
        followBack,
        oneWay,
        mutualCount,
        followingCount: followingIds.size,
        followersCount: followerIds.size,
    };
}

/*
 * Verify enumerated list lengths against the user-supplied "expected" counts (read from the Zwift
 * app/website, since Sauce does not expose the true counts to mods).
 *
 * IMPORTANT: a `syncGap*` value (expected − enumerated) is NOT a phantom-slot count. Un-accepted
 * follow requests ("phantoms") are invisible everywhere — they appear in NEITHER Sauce's enumerated
 * list NOR the count Zwift shows you — so no arithmetic on those numbers can reveal them. A non-zero
 * gap only means Sauce's cached list is out of sync with the count you entered.
 *
 * The only observable symptom of phantom slots is Zwift refusing new follows while your visible
 * following count is under the cap. That can't be auto-detected, so the caller passes `atLimit`
 * (a manual "Zwift won't let me follow anyone new" flag). When set, the hidden-slot count is
 * derivable as `limit − effectiveFollowing`.
 *
 *   expectedFollowing / expectedFollowers — numbers or null/'' (not provided)
 *   followingLen / followersLen           — actual enumerated list lengths
 *   atLimit                               — user confirms Zwift has hit the follow cap
 *   limit                                 — follow cap (default 5000)
 */
export function verify({expectedFollowing, expectedFollowers, followingLen, followersLen,
                        atLimit = false, limit = ZWIFT_FOLLOW_LIMIT} = {}) {
    const expFollowing = numOrNull(expectedFollowing);
    const expFollowers = numOrNull(expectedFollowers);
    // Sync lag: how far Sauce's cached list trails the count you entered. NOT phantom slots.
    const syncGapFollowing = expFollowing == null ? null : expFollowing - followingLen;
    const syncGapFollowers = expFollowers == null ? null : expFollowers - followersLen;
    // Quota is best expressed against the authoritative (expected) following count when we have it,
    // else against what we can see.
    const effectiveFollowing = expFollowing != null ? expFollowing : followingLen;
    // Hidden/phantom slots are only knowable once you've actually hit the cap: the difference
    // between the cap and your visible following count is what pending requests are consuming.
    const hiddenSlots = atLimit ? Math.max(0, limit - effectiveFollowing) : null;
    const slotsLeft = limit - effectiveFollowing;
    return {
        expectedFollowing: expFollowing,
        expectedFollowers: expFollowers,
        syncGapFollowing,
        syncGapFollowers,
        hasFollowingSyncGap: syncGapFollowing != null && syncGapFollowing !== 0,
        hasFollowersSyncGap: syncGapFollowers != null && syncGapFollowers !== 0,
        effectiveFollowing,
        hiddenSlots,
        slotsLeft,
        atLimit: !!atLimit,
        overLimit: effectiveFollowing > limit,
        limit,
    };
}

function numOrNull(v) {
    if (v == null || v === '') {
        return null;
    }
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

/*
 * Sync monitor — drives the explicit "wait for Sauce's cached lists to reach the counts you entered"
 * flow. Sauce syncs the follow lists from Zwift on its own background schedule (no force-sync RPC),
 * so a freshly-opened window often sees partial/empty lists. You feed the monitor observations
 * (current cached list lengths + the current time) and it decides whether syncing is still in
 * progress, has reached the target, or has stalled (stopped changing) long enough to give up.
 *
 * Pure + clock-injected (you pass `now`), so it's unit-testable headless with a fake clock — no
 * timers or Date.now() inside.
 *
 *   expectedFollowing / expectedFollowers — the counts read from the Zwift app/website (the target).
 *                                           null/'' means "no target for this field".
 *   stallMs — give up after the cached lengths go this long without changing AND without matching.
 *
 * Returns an object with observe({followingLen, followersLen, now}) -> {status, ...}:
 *   status 'matched'  — every provided target has been reached (cached length >= expected).
 *          'stalled'  — cached lengths unchanged for >= stallMs and target not reached (give up).
 *          'syncing'  — still climbing (or too soon to give up).
 * Match is >= (reached-or-exceeded), not strict equality, so a slightly-low number you typed won't
 * make sync stall forever if the cache overshoots. The first observe seeds the stall baseline; any
 * change to either length resets it; a matched result short-circuits regardless of stall.
 */
export function createSyncMonitor({expectedFollowing, expectedFollowers, stallMs = 60000} = {}) {
    const expF = numOrNull(expectedFollowing);
    const expR = numOrNull(expectedFollowers);
    let prevF = null;
    let prevR = null;
    let lastChangeAt = null;
    return {
        observe({followingLen, followersLen, now}) {
            const changed = followingLen !== prevF || followersLen !== prevR;
            if (lastChangeAt == null || changed) {
                lastChangeAt = now;
            }
            prevF = followingLen;
            prevR = followersLen;
            const matchedFollowing = expF == null || followingLen >= expF;
            const matchedFollowers = expR == null || followersLen >= expR;
            const hasTarget = expF != null || expR != null;
            const matched = hasTarget && matchedFollowing && matchedFollowers;
            const sinceChangeMs = now - lastChangeAt;
            const status = matched ? 'matched'
                : (sinceChangeMs >= stallMs ? 'stalled' : 'syncing');
            return {
                status,
                followingLen,
                followersLen,
                expectedFollowing: expF,
                expectedFollowers: expR,
                matchedFollowing,
                matchedFollowers,
                remainingFollowing: expF == null ? null : Math.max(0, expF - followingLen),
                remainingFollowers: expR == null ? null : Math.max(0, expR - followersLen),
                sinceChangeMs,
            };
        },
    };
}

/*
 * Choose which entries of `pool` to act on.
 *   all  — true selects the whole pool
 *   count — otherwise, take the first N (clamped to [0, pool.length])
 */
export function selectForRemoval(pool = [], {count = 0, all = false} = {}) {
    if (all) {
        return pool.slice();
    }
    const n = Math.max(0, Math.min(pool.length, Math.floor(Number(count) || 0)));
    return pool.slice(0, n);
}

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/*
 * Run an async action over a list of ids, SEQUENTIALLY, with a throttle delay between calls (never
 * parallel — respects Zwift rate limits). Errors on individual items are captured and do not abort
 * the run; an AbortSignal or a shouldStop() callback stops it cleanly between items.
 *
 * CHUNKING: Zwift only accepts a limited number of new follows at a time before it starts silently
 * dropping them, so items can be sent in fixed-size chunks with a longer pause between chunks.
 * When `chunkSize > 0`, after every `chunkSize` items (and only if more remain) the runner waits
 * `chunkDelayMs` instead of the per-item `delayMs`. e.g. chunkSize:10, chunkDelayMs:5000 → send 10,
 * pause 5s, repeat. Set chunkSize:0 to disable chunking (plain per-item throttle).
 *
 *   ids        — array of athlete ids
 *   action     — async (id) => result   (e.g. id => rpc.setFollowing(id))
 *   delayMs    — throttle between items within a chunk (default 600; none after the last item)
 *   chunkSize  — items per chunk before a longer pause (default 0 = no chunking)
 *   chunkDelayMs — pause between chunks in ms (default 0)
 *   signal     — optional AbortSignal
 *   shouldStop — optional () => boolean, checked before each item
 *   onProgress — optional ({done,total,ok,failed,id}) => void, called after each item
 *   onChunkPause — optional ({done,total,remaining,delayMs}) => void, called before each chunk pause
 *   sleep      — injectable delay fn (for tests)
 *
 * Returns {ok, failed, done, total, aborted, errors:[{id,message}], requested:[ids]} where
 * `requested` collects ids whose action returned {followRequest:true} (pending, still cancellable).
 */
export async function runBatch(ids = [], action, {delayMs = 600, chunkSize = 0, chunkDelayMs = 0,
                                                  signal, shouldStop, onProgress, onChunkPause,
                                                  sleep = defaultSleep} = {}) {
    const total = ids.length;
    const result = {ok: 0, failed: 0, done: 0, total, aborted: false, errors: [], requested: []};
    for (let i = 0; i < ids.length; i++) {
        if ((signal && signal.aborted) || (shouldStop && shouldStop())) {
            result.aborted = true;
            break;
        }
        const id = ids[i];
        try {
            const r = await action(id);
            result.ok++;
            if (r && r.followRequest) {
                result.requested.push(id);
            }
        } catch (e) {
            result.failed++;
            result.errors.push({id, message: (e && e.message) ? e.message : String(e)});
        }
        result.done++;
        if (onProgress) {
            onProgress({done: result.done, total, ok: result.ok, failed: result.failed, id});
        }
        if (i >= ids.length - 1) {
            continue;                             // no delay after the last item
        }
        const atChunkBoundary = chunkSize > 0 && result.done % chunkSize === 0;
        if (atChunkBoundary && chunkDelayMs > 0) {
            if (onChunkPause) {
                onChunkPause({done: result.done, total, remaining: total - result.done,
                              delayMs: chunkDelayMs});
            }
            await sleep(chunkDelayMs);
        } else if (delayMs > 0) {
            await sleep(delayMs);
        }
    }
    return result;
}
