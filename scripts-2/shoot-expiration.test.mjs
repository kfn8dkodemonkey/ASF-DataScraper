import test from "node:test";
import assert from "node:assert/strict";
import { cleanupExpiredShoots } from "./cleanup-expired-shoots.mjs";
import { insertOnly } from "./insert-only.mjs";
import { isValidDateOnly, localDateOnly, partitionShootCandidates, shootExpiration } from "./shoot-expiration.mjs";

const today = "2026-12-10";
const shoot = (overrides = {}) => ({ shootId: "fixture", date: "2026-12-09", venueId: "club", isVerified: false, ...overrides });

test("date-only expiration keeps today, in-progress, and future Shoots and expires after final day", () => {
  assert.equal(shootExpiration(shoot({ date: "2026-12-09" }), today).status, "expired");
  assert.equal(shootExpiration(shoot({ date: "2026-12-01", endDate: "2026-12-09" }), today).status, "expired");
  assert.equal(shootExpiration(shoot({ date: today }), today).status, "active");
  assert.equal(shootExpiration(shoot({ date: "2026-12-09", endDate: today }), today).status, "active");
  assert.equal(shootExpiration(shoot({ date: "2026-12-11" }), today).status, "active");
});

test("expiration ignores organizer, claim, verification, event type, and ShootGroup fields", () => {
  for (const record of [
    shoot({ venueId: "claimed", isClaimed: true, isVerified: true, eventType: "destination", group: { groupId: "series" } }),
    shoot({ venueId: null, associationId: "NFAA", isVerified: false, eventType: "local" }),
  ]) assert.equal(shootExpiration(record, today).status, "expired");
});

test("invalid or absent dates are indeterminate and never expire", () => {
  for (const date of ["2026-02-30", "12/10/2026", "", null, undefined]) {
    assert.equal(shootExpiration(shoot({ date }), today).status, "indeterminate");
  }
  assert.equal(shootExpiration(shoot({ date: "2026-12-09", endDate: "invalid" }), today).status, "indeterminate");
  assert.equal(isValidDateOnly("2024-02-29"), true);
  assert.equal(isValidDateOnly("2025-02-29"), false);
});

test("partition routes expired records to discard and invalid-date records to review", () => {
  const result = partitionShootCandidates([shoot(), shoot({ shootId: "future", date: "2026-12-11" }), { status: "valid", normalizedCandidate: shoot({ shootId: "bad", date: "bad" }) }], { today });
  assert.equal(result.expired.length, 1);
  assert.equal(result.active.length, 1);
  assert.equal(result.indeterminate.length, 1);
});

test("date-only strings do not shift across timezone offsets; system date helper uses local calendar fields", () => {
  assert.equal(shootExpiration(shoot({ date: "2026-12-10" }), "2026-12-10").status, "active");
  assert.equal(localDateOnly(new Date(2026, 11, 10, 23, 59)), "2026-12-10");
});

function collectionFixture(records) {
  let stored = structuredClone(records);
  const calls = { delete: [], findOne: [] };
  return {
    calls,
    find: () => ({ toArray: async () => structuredClone(stored) }),
    findOne: async filter => { calls.findOne.push(filter); return structuredClone(stored.find(record => record.shootId === filter.shootId) || null); },
    deleteOne: async filter => {
      calls.delete.push(filter);
      const index = stored.findIndex(record => record.shootId === filter.shootId && record.date === filter.date
        && (filter.endDate?.$exists === false ? !Object.hasOwn(record, "endDate") : record.endDate === filter.endDate));
      if (index < 0) return { deletedCount: 0 };
      stored.splice(index, 1);
      return { deletedCount: 1 };
    },
    get stored() { return structuredClone(stored); },
    set stored(value) { stored = structuredClone(value); },
  };
}

test("cleanup preview reports expired records without writes and is repeatable", async () => {
  const collection = collectionFixture([shoot(), shoot({ shootId: "today", date: today }), shoot({ shootId: "bad", date: "bad" })]);
  const preview = await cleanupExpiredShoots(collection, { today });
  assert.deepEqual(preview.counts, { examined: 3, expired: 1, deleted: 0, skipped: 2, failed: 0 });
  assert.equal(collection.calls.delete.length, 0);
  const second = await cleanupExpiredShoots(collection, { today });
  assert.equal(second.counts.expired, 1);
});

test("cleanup rechecks dates before deletion and preserves other collections by operating only on supplied Shoots", async () => {
  const collection = collectionFixture([shoot(), shoot({ shootId: "multi", date: "2026-12-01", endDate: "2026-12-08" })]);
  const originalFindOne = collection.findOne;
  collection.findOne = async filter => {
    const current = await originalFindOne(filter);
    if (current?.shootId === "fixture") collection.stored = collection.stored.map(record => record.shootId === "fixture" ? { ...record, endDate: "2026-12-12" } : record);
    return current?.shootId === "fixture" ? { ...current, endDate: "2026-12-12" } : current;
  };
  const result = await cleanupExpiredShoots(collection, { apply: true, today });
  assert.equal(result.counts.expired, 2);
  assert.equal(result.counts.deleted, 1);
  assert.equal(result.counts.skipped, 1);
  assert.deepEqual(collection.stored.map(record => record.shootId), ["fixture"]);
});

test("cleanup skips expired records without a stable Shoot ID", async () => {
  const collection = collectionFixture([{ date: "2026-12-09" }]);
  const result = await cleanupExpiredShoots(collection, { apply: true, today });
  assert.equal(result.counts.expired, 1);
  assert.equal(result.counts.deleted, 0);
  assert.equal(result.counts.skipped, 1);
  assert.equal(collection.calls.delete.length, 0);
});

test("repeat cleanup deletes nothing after expired Shoots were removed", async () => {
  const collection = collectionFixture([shoot()]);
  const first = await cleanupExpiredShoots(collection, { apply: true, today });
  const second = await cleanupExpiredShoots(collection, { apply: true, today });
  assert.equal(first.counts.deleted, 1);
  assert.equal(second.counts.expired, 0);
  assert.equal(second.counts.deleted, 0);
});

test("shared Shoot persistence refuses expired candidates before database reads or writes", async () => {
  let calls = 0;
  const Model = { findOne: () => { calls++; throw new Error("must not query"); }, create: () => { calls++; throw new Error("must not write"); } };
  const result = await insertOnly(Model, { shootId: "old" }, shoot({ shootId: "old" }), "Shoot");
  assert.equal(result.status, "expired");
  assert.equal(calls, 0);
});
