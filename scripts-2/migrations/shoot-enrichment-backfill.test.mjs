import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  EXCLUDED_SOURCE_IDS,
  matchIdentity,
  planEnrichment,
  selectEligibleCandidates,
} from "./shoot-enrichment-backfill.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("selects the 55 accepted NFAA enrichment candidates and excludes approved source IDs", () => {
  const preview = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts-2/review_log/nfaa-events-review-2026-12-01T05-39-09-755Z.json"), "utf8"));
  const snapshot = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts-2/review_log/release-snapshot-2026-11-20.ejson.json"), "utf8"));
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
