import test from "node:test";
import assert from "node:assert/strict";
import {
  EXCLUDED_SOURCE_IDS,
  matchIdentity,
  planEnrichment,
  selectEligibleCandidates,
} from "./shoot-enrichment-backfill.mjs";

test("selects 55 matching NFAA candidates and excludes approved source IDs", () => {
  const sourceIds = [...EXCLUDED_SOURCE_IDS, ...Array.from({ length: 55 }, (_, index) => String(40000 + index))];
  const baselineShoots = sourceIds.map((externalId, index) => ({
    shootId: `event${index}20270101club`,
    sname: `Event ${index}`,
    date: "2027-01-01",
    endDate: null,
    source: { externalId },
  }));
  const preview = {
    validRecords: baselineShoots.map(record => ({
      ...record,
      source: { ...record.source, name: "NFAA Find an Event Calendar" },
    })),
  };
  const snapshot = { collections: { shoots: baselineShoots } };
  const candidates = selectEligibleCandidates(preview, snapshot);
  assert.equal(candidates.length, 55);
  for (const excluded of EXCLUDED_SOURCE_IDS) {
    assert.equal(candidates.some(candidate => String(candidate.source.externalId) === excluded), false);
  }
});

test("requires canonical Shoot, source, title, and date identity match", () => {
  const candidate = {
    shootId: "event20270101club",
    source: { externalId: "123" },
    sname: "Event",
    date: "2027-01-01",
    endDate: "2027-01-02",
  };
  assert.equal(matchIdentity({ ...candidate, venueId: "club" }, candidate), true);
  assert.equal(matchIdentity({ ...candidate, sname: "Other" }, candidate), false);
  assert.equal(matchIdentity({ ...candidate, endDate: null }, candidate), false);
});

test("plans only missing approved fields and preserves equivalent populated values", () => {
  const current = { description: "Existing description", shootType: ["Indoor Target"] };
  const candidate = {
    description: "Existing description",
    shootType: ["Indoor Target"],
    shootFormat: ["NFAA 300 Round"],
    registrationUrl: "https://register.example/event",
    entryFee: "$20",
  };
  const plan = planEnrichment(current, candidate);
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(plan.set, {
    shootFormat: ["NFAA 300 Round"],
    registrationUrl: "https://register.example/event",
  });
  assert.equal(Object.hasOwn(plan.set, "entryFee"), false);
});

test("marks conflicting existing values without producing partial record updates", () => {
  const current = { description: "Verified existing text", shootType: ["Indoor Target"] };
  const candidate = { description: "Different source text", shootType: ["Outdoor Target"], shootFormat: ["NFAA 300 Round"] };
  const plan = planEnrichment(current, candidate);
  assert.deepEqual(plan.conflicts, ["description", "shootType"]);
  assert.deepEqual(plan.set, { shootFormat: ["NFAA 300 Round"] });
});
