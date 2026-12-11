import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import ShootV2Schema from "./models/ShootV2Schema.mjs";
import { applyEventClassification, moveInvalidCandidatesToReview, validateV2Candidate } from "./candidate-validator.mjs";
import { insertOnly, structuralId, structuralVenueId } from "./insert-only.mjs";

const makeShoot = (overrides = {}) => {
  const candidate = { sname: "Regional State Shoot", date: "2027-01-01", endDate: "2027-01-03", venueId: "clubdenverco", shootId: "regionalstateshoot20270101clubdenverco", isVerified: false, isLeague: false, sanctioningAssociationIds: [], eventLocation: null, ...overrides };
  candidate.shootId = structuralId(candidate.sname, candidate.date, candidate.venueId);
  return candidate;
};

test("normal candidate review stage classifies before validation", () => {
  const ready = [makeShoot()];
  const review = [];
  moveInvalidCandidatesToReview(ready, "Shoot", review);
  assert.equal(ready[0].eventType, "regional");
  assert.equal(ready[0].isDestination, false);
  assert.equal(ready[0].durationDays, 3);
  assert.equal(review.length, 0);
});

test("reviewed candidate helper reuses temporary identity evidence", () => {
  const candidate = makeShoot({ sname: "Club Shoot", group: { groupId: "asa-pro-am", groupName: "ASA Pro/Am", groupType: "ASA Pro/Am", ownerID: "ASA" }, classificationEvidence: { entryFeeMin: 75 } });
  applyEventClassification(candidate);
  assert.equal(candidate.eventType, "destination");
  assert.equal(candidate.isDestination, true);
  assert.equal(candidate.durationDays, 3);
  assert.equal("classificationEvidence" in candidate, true);
  assert.deepEqual(validateV2Candidate(candidate, "Shoot"), []);
});

test("schema validates new classification and remains compatible with legacy records", async () => {
  const Shoot = mongoose.model("ClassificationCompatibilityTestShoot", ShootV2Schema);
  const legacy = makeShoot({ eventType: undefined, isDestination: false });
  assert.equal(await new Shoot(legacy).validate().then(() => true), true);
  assert.equal(await new Shoot({ ...makeShoot(), eventType: "regional", isDestination: true }).validate().then(() => true, () => false), false);
  assert.equal(await new Shoot({ ...makeShoot(), eventType: "unknown" }).validate().then(() => true, () => false), false);
  assert.equal(await new Shoot({ ...makeShoot(), eventType: "destination", isDestination: true, durationDays: 3 }).validate().then(() => true), true);
});

test("direct Shoot insertion classifies before create and strips transient evidence", async () => {
  const venue = { vname: "Club", venueId: structuralVenueId("Club", "Denver", "CO"), location: { city: "Denver", state: "CO" } };
  const group = { groupId: "asa-pro-am", groupName: "ASA Pro/Am", groupType: "ASA Pro/Am", ownerID: "ASA" };
  const db = { collection: name => ({ findOne: async query => name === "venues" ? (query.venueId === venue.venueId ? venue : null) : name === "shootGroups" ? group : name === "organizations" && query.orgId === "ASA" ? { orgId: "ASA", organizationType: "Association", isClaimed: false } : null, find: () => ({ toArray: async () => [{ orgId: "ASA", organizationType: "Association" }] }) }) };
  const Model = {
    db,
    find: () => ({ lean: async () => [] }),
    create: async candidate => { Model.created = structuredClone(candidate); },
  };
  const candidate = makeShoot({ venueId: venue.venueId, shootId: structuralId("Club Shoot", "2027-01-01", venue.venueId), sname: "Club Shoot", group, sanctioningAssociationIds: ["ASA"], classificationEvidence: { entryFeeMin: 75 } });
  const result = await insertOnly(Model, { shootId: candidate.shootId }, candidate, "Shoot");
  assert.equal(result.inserted, true);
  assert.equal(Model.created.eventType, "destination");
  assert.equal(Model.created.isDestination, true);
  assert.equal("classificationEvidence" in Model.created, false);
});

test("unsupported evidence types fail closed without leaking to persistence", async () => {
  const candidate = makeShoot({ classificationEvidence: { entryFeeMin: "75", eventSiteType: ["Resort"], eventSiteTypeConfirmed: true } });
  applyEventClassification(candidate);
  assert.equal(candidate.eventType, "regional");
  assert.equal("classificationEvidence" in candidate, true);
});
