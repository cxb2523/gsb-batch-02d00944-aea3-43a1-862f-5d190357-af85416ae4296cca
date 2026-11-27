import { test } from "node:test";
import assert from "node:assert/strict";

import { createEntryLifecycle } from "./orbEntryLifecycle.ts";

// Deterministic timer harness: no real wall clock, no rAF. The lifecycle only
// needs setTimeout/clearTimeout, and the component owns rAF itself.
function createFakeTimers() {
  type Scheduled = { handle: number; callback: () => void; when: number };
  const queue: Scheduled[] = [];
  let now = 0;
  let nextHandle = 1;

  return {
    now: () => now,
    timers: {
      setTimeout: (callback: () => void, delayMs: number) => {
        const handle = nextHandle += 1;
        queue.push({ handle, callback, when: now + delayMs });
        return handle;
      },
      clearTimeout: (handle: number) => {
        const index = queue.findIndex((entry) => entry.handle === handle);
        if (index >= 0) queue.splice(index, 1);
      },
    },
    advance(ms: number) {
      const deadline = now + ms;
      while (true) {
        const due = queue
          .filter((entry) => entry.when <= deadline)
          .sort((a, b) => a.when - b.when);
        if (due.length === 0) break;
        const next = due[0];
        now = next.when;
        const index = queue.indexOf(next);
        queue.splice(index, 1);
        next.callback();
      }
      now = deadline;
    },
    pendingCount: () => queue.length,
  };
}

function createHarness(delayMs = 500) {
  const fake = createFakeTimers();
  const events: string[] = [];
  const lifecycle = createEntryLifecycle({
    delayMs,
    timers: fake.timers,
    onCommitMaterial: () => events.push("commit"),
    onReset: () => events.push("reset"),
  });
  return { fake, events, lifecycle };
}

test("first glow schedules one delayed material commit", () => {
  const { fake, events, lifecycle } = createHarness();

  lifecycle.scheduleEntry();
  assert.equal(lifecycle.phase(), "delay");
  assert.equal(fake.pendingCount(), 1);

  fake.advance(499);
  assert.deepEqual(events, []);

  fake.advance(1);
  assert.deepEqual(events, ["commit"]);
  assert.equal(lifecycle.phase(), "committed");
  assert.equal(fake.pendingCount(), 0);
});

test("repeated first-glow reports do not restart or duplicate the delay", () => {
  const { fake, events, lifecycle } = createHarness();

  lifecycle.scheduleEntry();
  fake.advance(300);
  lifecycle.scheduleEntry();
  lifecycle.scheduleEntry();
  assert.equal(fake.pendingCount(), 1);

  // The original schedule still fires at t=500, not 500ms after the repeats.
  fake.advance(200);
  assert.deepEqual(events, ["commit"]);
});

test("beginSnap cancels a pending entry delay and invalidates its timer", () => {
  const { fake, events, lifecycle } = createHarness();

  lifecycle.scheduleEntry();
  fake.advance(200);
  const token = lifecycle.beginSnap();
  assert.equal(lifecycle.phase(), "snap");
  assert.equal(fake.pendingCount(), 0);
  assert.equal(lifecycle.isSnapCurrent(token), true);

  // Even if the stale timeout had somehow survived, its token is dead.
  fake.advance(1000);
  assert.deepEqual(events, []);
  assert.equal(lifecycle.isSnapCurrent(token), true);
});

test("glow during a snap is re-armed when the entering snap finishes", () => {
  const { fake, events, lifecycle } = createHarness();

  lifecycle.beginSnap();
  lifecycle.scheduleEntry(); // glow arrives mid-snap
  assert.equal(lifecycle.phase(), "snap");
  assert.equal(fake.pendingCount(), 0);

  lifecycle.finishSnap(true);
  assert.equal(lifecycle.phase(), "delay");
  fake.advance(500);
  assert.deepEqual(events, ["commit"]);
});

test("a finishing reset snap discards a pending entry completely", () => {
  const { fake, events, lifecycle } = createHarness();

  lifecycle.beginSnap();
  lifecycle.scheduleEntry();
  lifecycle.finishSnap(false);
  assert.equal(lifecycle.phase(), "resting");
  assert.equal(fake.pendingCount(), 0);

  fake.advance(1000);
  assert.deepEqual(events, ["reset"]);

  // A later glow starts a fresh delay rather than reusing the discarded one.
  lifecycle.scheduleEntry();
  fake.advance(500);
  assert.deepEqual(events, ["reset", "commit"]);
});

test("cancelEntry during the pending window leaves no dangling timer", () => {
  const { fake, events, lifecycle } = createHarness();

  lifecycle.scheduleEntry();
  fake.advance(100);
  lifecycle.cancelEntry();
  assert.equal(fake.pendingCount(), 0);
  assert.equal(lifecycle.phase(), "resting");

  fake.advance(1000);
  assert.deepEqual(events, []);

  // Re-entry after cancellation still works (the tap-during-delay bug).
  lifecycle.scheduleEntry();
  fake.advance(500);
  assert.deepEqual(events, ["commit"]);
});

test("a new snap generation invalidates the previous snap token", () => {
  const { lifecycle } = createHarness();

  const first = lifecycle.beginSnap();
  const second = lifecycle.beginSnap();
  assert.equal(lifecycle.isSnapCurrent(first), false);
  assert.equal(lifecycle.isSnapCurrent(second), true);

  lifecycle.cancelSnap();
  assert.equal(lifecycle.isSnapCurrent(second), false);
});

test("dispose clears pending work and makes every call inert", () => {
  const { fake, events, lifecycle } = createHarness();

  lifecycle.scheduleEntry();
  lifecycle.beginSnap();
  lifecycle.dispose();
  assert.equal(fake.pendingCount(), 0);

  fake.advance(1000);
  assert.deepEqual(events, []);

  lifecycle.scheduleEntry();
  lifecycle.beginSnap();
  lifecycle.finishSnap(true);
  lifecycle.cancelEntry();
  lifecycle.cancelSnap();
  lifecycle.dispose();
  assert.equal(fake.pendingCount(), 0);
  assert.equal(lifecycle.phase(), "resting");
  fake.advance(1000);
  assert.deepEqual(events, []);
});

test("once committed, further glow reports are ignored", () => {
  const { fake, events, lifecycle } = createHarness();

  lifecycle.scheduleEntry();
  fake.advance(500);
  lifecycle.scheduleEntry();
  lifecycle.scheduleEntry();
  assert.equal(fake.pendingCount(), 0);
  assert.deepEqual(events, ["commit"]);
  assert.equal(lifecycle.phase(), "committed");
});
