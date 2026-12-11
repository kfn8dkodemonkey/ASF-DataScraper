import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import ShootV2Schema from "./models/ShootV2Schema.mjs";
import { validateV2Candidate } from "./candidate-validator.mjs";
import { processShootCandidate } from "./shoot-processing.mjs";
import { assignMultiLocationIds, insertOnly, structuralId, structuralVenueId } from "./insert-only.mjs";
import { isValidShootId, shootIdBase } from "./shoot-id.mjs";

const makeShoot = overrides => ({
  sname: "Club Shoot",
  date: "2027-06-12",
  venueId: "archeryclubdenverco",
  eventLocation: null,
  isVerified: false,
  isLeague: false,
  sanctioningAssociationIds: [],
  ...overrides,
});

test("Venue organizer IDs preserve the existing formula exactly", () => {
  const candidate = makeShoot();
  const result = processShootCandidate(candidate);
  const legacyId = structuralId(candidate.sname, candidate.date, candidate.venueId);
  assert.equal(result.status, "ready");
  assert.equal(result.candidate.shootId, legacyId);
  assert.equal(isValidShootId(legacyId, result.candidate), true);
  assert.equal(result.candidate.orgId, undefined);
});

test("Association organizer receives a stable, type-qualified ID without changing eventLocation", () => {
  const location = { name: "Convention Hall", address: "1 Main St", city: "Memphis", state: "TN", zip: "38103", lat: 35.15, lng: -90.05 };
  const result = processShootCandidate(makeShoot({ venueId: null, orgId: "NFAA", eventLocation: location }));
  assert.equal(result.status, "ready");
  assert.equal(result.candidate.orgId, "NFAA");
  assert.equal(result.candidate.venueId, null);
  assert.deepEqual(result.candidate.eventLocation, location);
  assert.equal(result.candidate.shootId, "clubshoot20270612::association::nfaa");
  assert.equal(result.candidate.eventType, "local");
  assert.equal(isValidShootId(result.candidate.shootId, result.candidate), true);
});

test("Organizer is required and exactly one reference must be populated", () => {
  const noOrganizer = processShootCandidate(makeShoot({ venueId: null }));
  const bothOrganizers = processShootCandidate(makeShoot({ orgId: "NFAA" }));
  assert.equal(noOrganizer.status, "needs_review");
  assert.equal(bothOrganizers.status, "needs_review");
  assert.ok(noOrganizer.reasons.some(reason => reason.includes("exactly one")));
  assert.ok(bothOrganizers.reasons.some(reason => reason.includes("exactly one")));
  assert.ok(validateV2Candidate(makeShoot({ venueId: null }), "Shoot").some(reason => reason.includes("exactly one")));
});

test("Venue and Association organizer ID namespaces cannot collide", () => {
  const orgId = shootIdBase({ sname: "Event", date: "2027-06-12", orgId: "ASA" });
  const venueId = shootIdBase({ sname: "Event", date: "2027-06-12", venueId: "associationasa" });
  assert.notEqual(orgId, venueId);
  assert.match(orgId, /::association::asa$/);
  assert.equal(isValidShootId(orgId, { sname: "Event", date: "2027-06-12", orgId: "ASA" }), true);
});

test("multi-location suffix assignment supports Association organizers", () => {
  const candidates = [
    makeShoot({ venueId: null, orgId: "NFAA", eventLocation: { name: "Site B", city: "B", state: "TN" } }),
    makeShoot({ venueId: null, orgId: "NFAA", eventLocation: { name: "Site A", city: "A", state: "TN" } }),
  ];
  const duplicates = assignMultiLocationIds(candidates);
  assert.equal(duplicates.length, 0);
  assert.deepEqual(candidates.map(candidate => candidate.shootId), [
    "clubshoot20270612::association::nfaa2",
    "clubshoot20270612::association::nfaa1",
  ]);
  assert.ok(candidates.every(candidate => isValidShootId(candidate.shootId, candidate)));
});

test("Shoot schema accepts either organizer and rejects missing or dual references", async () => {
  const Shoot = mongoose.models.ShootOrganizerRelationshipTest
    || mongoose.model("ShootOrganizerRelationshipTest", ShootV2Schema);
  const venueCandidate = processShootCandidate(makeShoot()).candidate;
  const associationCandidate = processShootCandidate(makeShoot({ venueId: null, orgId: "NFAA" })).candidate;
  assert.equal(await new Shoot(venueCandidate).validate().then(() => true, () => false), true);
  assert.equal(await new Shoot(associationCandidate).validate().then(() => true, () => false), true);
  assert.equal(await new Shoot({ ...venueCandidate, venueId: undefined }).validate().then(() => true, () => false), false);
  assert.equal(await new Shoot({ ...venueCandidate, orgId: "NFAA" }).validate().then(() => true, () => false), false);
});

function mockModel({ venue, association, duplicate = false } = {}) {
  const model = {
    db: {
      collection(name) {
        return {
          findOne: async query => name === "venues"
            ? (venue?.venueId === query.venueId ? venue : null)
            : (association?.orgId === query.orgId ? association : null),
          find: () => ({ toArray: async () => association ? [{ orgId: association.orgId, organizationType: "Association" }] : [] }),
        };
      },
    },
    find: () => ({ lean: async () => [] }),
    create: async candidate => {
      model.createCalls++;
      model.created = structuredClone(candidate);
      if (duplicate) { const error = new Error("duplicate"); error.code = 11000; throw error; }
    },
    findOne: () => ({ lean: async () => duplicate ? { shootId: "already-there" } : null }),
    createCalls: 0,
    updateCalls: 0,
  };
  return model;
}

test("insert-only resolves Venue and Association organizers against their own catalogs", async () => {
  const venue = { vname: "Organizer Club", venueId: structuralVenueId("Organizer Club", "Denver", "CO"), location: { city: "Denver", state: "CO" } };
  const association = { orgId: "NFAA", organizationType: "Association", isClaimed: false };
  const venueCandidate = processShootCandidate(makeShoot({ venueId: venue.venueId, shootId: undefined })).candidate;
  const associationCandidate = processShootCandidate(makeShoot({ venueId: null, orgId: "NFAA", shootId: undefined })).candidate;
  const venueModel = mockModel({ venue });
  const associationModel = mockModel({ association });
  assert.equal((await insertOnly(venueModel, { shootId: venueCandidate.shootId }, venueCandidate, "Shoot")).inserted, true);
  assert.equal((await insertOnly(associationModel, { shootId: associationCandidate.shootId }, associationCandidate, "Shoot")).inserted, true);

  const unknownVenueModel = mockModel();
  const unknownAssociationModel = mockModel();
  assert.equal((await insertOnly(unknownVenueModel, { shootId: venueCandidate.shootId }, venueCandidate, "Shoot")).needsReview, true);
  assert.equal((await insertOnly(unknownAssociationModel, { shootId: associationCandidate.shootId }, associationCandidate, "Shoot")).needsReview, true);
  assert.equal(unknownVenueModel.createCalls, 0);
  assert.equal(unknownAssociationModel.createCalls, 0);
});

test("insert-only duplicate remains unchanged and is never updated", async () => {
  const associationCandidate = processShootCandidate(makeShoot({ venueId: null, orgId: "NFAA", shootId: undefined })).candidate;
  const model = mockModel({ association: { orgId: "NFAA", organizationType: "Association", isClaimed: false }, duplicate: true });
  const result = await insertOnly(model, { shootId: associationCandidate.shootId }, associationCandidate, "Shoot");
  assert.equal(result.inserted, false);
  assert.ok(Array.isArray(result.differences));
  assert.equal(model.createCalls, 1);
  assert.equal(model.updateCalls, 0);
});

test("repeated shared Shoot persistence runs keep one record and never refresh it", async () => {
  const association = { orgId: "NFAA", organizationType: "Association", isClaimed: false };
  const candidate = processShootCandidate(makeShoot({ venueId: null, orgId: "NFAA", shootId: undefined })).candidate;
  let stored = null;
  const model = {
    db: {
      collection: name => ({
        findOne: async query => name === "organizations" && query.orgId === association.orgId ? association : null,
        find: () => ({ toArray: async () => [association] }),
      }),
    },
    find: query => ({ lean: async () => [] }),
    findOne: query => ({ lean: async () => stored?.shootId === query.shootId ? structuredClone(stored) : null }),
    async create(value) {
      if (stored) {
        const error = new Error("duplicate key");
        error.code = 11000;
        throw error;
      }
      stored = structuredClone(value);
    },
    updateCalls: 0,
  };

  const first = await insertOnly(model, { shootId: candidate.shootId }, candidate, "Shoot");
  const original = structuredClone(stored);
  const secondCandidate = { ...candidate, description: "Changed source description" };
  const second = await insertOnly(model, { shootId: candidate.shootId }, secondCandidate, "Shoot");

  assert.equal(first.inserted, true);
  assert.equal(second.inserted, false);
  assert.ok(second.differences.includes("description"));
  assert.deepEqual(stored, original);
  assert.equal(model.updateCalls, 0);
});
