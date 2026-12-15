# Follow Manager

A [Sauce for Zwift](https://github.com/SauceLLC/sauce4zwift) **mod** for managing your Zwift
follows in bulk.

Zwift lets you follow at most **5,000** people, and its own UI gives you no practical way to manage
lists that run into the thousands. Worse: when you request to follow someone who never accepts (or
rejects), that pending request **still counts toward your 5,000 limit** but is **invisible
everywhere** — it never appears in your following list *and* it isn't included in the following
count Zwift shows you. So you can silently run out of slots with no number to explain why. Follow
Manager helps you:

- **Follow back everyone who follows you** — one button, throttled and safe.
- **Prune one-way follows toward a target** — pick how many to remove; review the exact list first.
- **Reveal hidden slots** — because phantoms can't be counted directly, when Zwift refuses new
  follows you tick *I've hit the limit* and the mod derives how many slots are hidden
  (`5,000 − your visible following count`).

> [!WARNING]
> Following and unfollowing act on your **real Zwift account** through Sauce's authenticated session.
> Bulk actions are throttled and always ask for confirmation, but they are still real. Start small.

## Before you act: let the numbers match

When Sauce connects to Zwift it loads your follow lists **in the background, a page at a time**, which takes from a
few seconds to several minutes for big lists. Until it's done, the lists the mod sees are **incomplete**, and acting
on them goes wrong: someone who does follow you back can show up as "doesn't follow you back" (and get unfollowed),
and someone you already follow can show up under "follow back". So:

1. Look up your own **Following** and **Followers** numbers in the Zwift Companion app or on your zwift.com profile.
2. Type them into **Zwift shows I'm following** and **Zwift shows my followers**.
3. Press **Sync** and wait. The line under it counts up ("Syncing… following 3,120 / 4,987 · followers …").
4. Act only once it says **✓ Synced**: both lists have reached your numbers, and the follow-back and prune lists
   unlock.

If Sauce stops loading for 60 seconds before reaching your numbers, Sync gives up and says **⚠ Sync gave up**, with
the counts it got. The lists then work but may be missing people: press **Sync again** rather than prune from a
partial list.

## What it shows

Right-click the window (on the "By Paul Curtis" line at the top) to show Sauce's title bar: drag the window by
it, minimize or close it. Right-click again to hide it.

The Control window has three parts:

1. **Sync + quota gauge + hidden-slot check.** Sauce syncs your follow lists from Zwift on its own
   background schedule, so a freshly-opened window starts at **0 / 0**. Enter your *Following* /
   *Followers* counts from the Zwift companion app or [zwift.com](https://www.zwift.com) profile and
   press **Sync** — the mod then waits, showing live progress, until Sauce's cached lists reach
   those counts, and only then unlocks the action lists. If the cached lists stop growing for
   **60 seconds** without reaching your counts, sync **gives up** and works with the partial list
   (with a warning). A gauge shows `following / 5,000`; if Zwift is refusing new follows, tick
   **I've hit the 5,000 limit** and the mod shows how many slots are hidden by un-accepted pending
   requests (`5,000 − visible following`). It **warns but never blocks** you.
2. **Follow back your followers.** A scrollable list of everyone who follows you that you don't
   follow back. Remove anyone you don't want with the ✕, then **Follow all**.
   **Follows don't resolve right away:** a rider who approves their followers gets a request, and
   until they accept it your Following number in Zwift (and the lists here after a Sync) doesn't
   change, so right after a follow-back run it can look like it did less than it did.
   Unfollows go through at once.
3. **Prune your following.** By default this lists the people you follow who *don't* follow you back
   (toggle to include everyone). Set **how many to remove** (or Select all), fine-tune the list with
   ✕, then **Unfollow selected**.

Both bulk actions run **sequentially** to respect Zwift's rate limits, show a live progress bar, and
can be **Stopped** mid-run. Because Zwift only accepts a handful of new follows at a time before it
silently drops the rest, actions are sent in **batches** (default **10**) with a **pause between
batches** (**5 s**) — send 10, wait, send the next 10, with a short pause (0.6 s) between single
actions. Every bulk action asks you to confirm first.

### About the counts

Sauce does not expose your true follower/following counts to mods, and it doesn't force-sync on
demand — the cached follow lists fill in over the seconds/minutes after Sauce connects. That's why
the counts **you** enter (read them from the Zwift app/website) are used as a **sync target**:
pressing Sync waits until Sauce's enumerated lists reach those numbers before you act on them, so a
bulk action never runs against a half-synced list. If the lists stall short of your numbers for
60 seconds, sync gives up and shows what it has.

Phantom (un-accepted outgoing) follow requests are a different problem: they are invisible
**everywhere** — not in the enumerated list, and not in the count Zwift shows you — so no comparison
can reveal them. The only symptom is Zwift refusing new follows while your count sits below 5,000.
That's why the hidden-slot count is derived from the manual *I've hit the limit* checkbox
(`5,000 − visible following`) rather than measured. Zwift's API also doesn't let any mod enumerate
those pending requests, so they can't be individually cancelled from here — unfollow visible people
to free real slots.

## Install

Sauce loads mods as unpacked folders inside its **SauceMods** directory.

### Released version (recommended)

1. Download `follow-manager-vX.Y.Z.zip` from the [Releases](../../releases) page.
2. In Sauce, open **Settings → Mods** and use **Open mods folder**.
3. Unzip so you get a `follow-manager/` folder inside SauceMods.
4. Quit Sauce completely (from the system tray or menu bar), start it again, and enable
   **Follow Manager** in **Settings → Mods**.
5. In **Settings → Windows**, under **Add new window**, add **Follow Manager — Control**.

To update: quit Sauce, replace the `follow-manager/` folder with the new one, and start Sauce again.

What's new in each release, and in our other mods: [caffecter.com/news.html](https://www.caffecter.com/news.html).

**Updating from 0.1.0:** 0.2.0 changed the window from a Windows-framed window to Sauce's standard mod window, but
Sauce keeps each window's frame setting from when you added it. So after updating, in **Settings → Windows** remove
**Follow Manager — Control** and add it again under **Add new window**.

### From source (developers)

```sh
npm run dev-link        # junction this repo into SauceMods (restart Sauce after)
npm run build           # produce dist/follow-manager/ (a clean release folder)
npm run install-release # copy that folder into SauceMods
npm run package         # zip the committed files for a GitHub release
npm test                # headless unit tests for the follow engine
```

## License

GPL-3.0-or-later. See [LICENSE](LICENSE).
