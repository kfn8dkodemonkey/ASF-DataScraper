import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import AssociationV2Schema from "./models/AssociationV2Schema.mjs";
import ShootGroupV2Schema from "./models/ShootGroupV2Schema.mjs";
import ShootV2Schema from "./models/ShootV2Schema.mjs";
import VenueV2Schema from "./models/VenueV2Schema.mjs";
import { processShootCandidate, processShootCollections, processVenueCandidate, processVenueCollections } from "./shoot-processing.mjs";
import { insertOnly, structuralId, structuralVenueId } from "./insert-only.mjs";

const fixture = overrides => ({
  sname: "  State JOAD Shoot ",
  date: "2027-05-01",
  endDate: "2027-05-03",
  venueId: "clubdenverco",
  eventLocation: { name: "  North Range ", address: null, city: " Denver ", state: " CO ", zip: null, lat: 39.7392, lng: -104.9903 },
  group: { groupId: "state-joad", groupName: "State JOAD", groupType: "series", ownerAssociationId: "USA_ARCHERY" },
  sanctioningAssociationIds: ["USA_ARCHERY"],
  ...overrides,
});

test("shared Shoot processor normalizes, classifies, derives duration and preserves V2 relationships", () => {
  const result = processShootCandidate(fixture(), { classificationEvidence: { eventLevel: "State" } });
  assert.equal(result.status, "ready");
  assert.deepEqual(result.reasons, []);
  assert.equal(result.candidate.sname, "State JOAD Shoot");
  assert.equal(result.candidate.eventLocation.name, "North Range");
  assert.equal(result.candidate.eventType, "state");
  assert.equal(result.candidate.isDestination, false);
  assert.equal(result.candidate.durationDays, 3);
  assert.equal(result.candidate.shootId, structuralId("State JOAD Shoot", "2027-05-01", "clubdenverco"));
  assert.equal(result.candidate.group.groupId, "state-joad");
  assert.deepEqual(result.candidate.sanctioningAssociationIds, ["USA_ARCHERY"]);
  assert.equal(result.candidate.classificationEvidence.eventLevel, "State");
});

test("incomplete identity is classified and routed to review without fabricating IDs", () => {
  const result = processShootCandidate(fixture({ venueId: null, shootId: undefined }), { classificationEvidence: { eventLevel: "State" } });
  assert.equal(result.status, "needs_review");
  assert.equal(result.candidate.eventType, "state");
  assert.equal(result.candidate.durationDays, 3);
  assert.equal(result.candidate.isDestination, false);
  assert.equal(result.candidate.shootId, undefined);
  assert.ok(result.reasons.some(reason => reason.includes("exactly one organizer reference")));
});

test("Venue processor derives only source-confirmed structural identity and defaults isClaimed", () => {
  const venue = processVenueCandidate({
    vname: "  Denver Archery Club ",
    location: { address: null, city: " Denver ", state: " CO ", zip: null, lat: 39.7, lng: -104.9 },
  });
  assert.equal(venue.status, "ready");
  assert.equal(venue.candidate.vname, "Denver Archery Club");
  assert.equal(venue.candidate.venueId, structuralId("Denver Archery Club", "Denver", "CO"));
  assert.equal(venue.candidate.isClaimed, false);
  const incomplete = processVenueCandidate({ vname: "Physical Site", location: { city: "TBD", state: "CO" } });
  assert.equal(incomplete.status, "needs_review");
  assert.equal(incomplete.candidate.venueId, null);
});

test("incoming eventType cannot bypass verified Destination identity", () => {
  const result = processShootCandidate(fixture({ eventType: "destination", isDestination: false, durationDays: 99 }));
  assert.equal(result.status, "ready");
  assert.equal(result.candidate.eventType, "local");
  assert.equal(result.candidate.isDestination, false);
  assert.equal(result.candidate.durationDays, 3);
});

test("unverified major event remains valid with a transient Destination review flag", () => {
  const result = processShootCandidate(fixture({ sname: "The Vegas Shoot", endDate: null }));
  assert.equal(result.status, "ready");
  assert.equal(result.candidate.eventType, "local");
  assert.equal(result.candidate.isDestination, false);
  assert.deepEqual(result.reviewFlags, ["destination_identity_unverified"]);
  assert.equal(Object.keys(result.candidate).includes("classificationReviewFlags"), false);
});

test("all V2 schemas bind to the intended collections and preserve canonical Association fields", () => {
  assert.equal(ShootV2Schema.options.collection, "shoots");
  assert.equal(VenueV2Schema.options.collection, "venues");
  assert.equal(ShootGroupV2Schema.options.collection, "shootGroups");
  assert.equal(AssociationV2Schema.options.collection, "associations");
  const Association = mongoose.model("V2AssociationContractTest", AssociationV2Schema);
  const association = new Association({ AssocID: "USA_ARCHERY", acronym: "USAA", assocName: "USA Archery" });
  assert.equal(association.validateSync(), undefined);
  assert.equal(association.AssocID, "USA_ARCHERY");
});

test("direct insert checks canonical group and Association relationships before create", async () => {
  const group = { groupId: "asa-pro-am", groupName: "ASA Pro/Am", groupType: "ASA Pro/Am", ownerAssociationId: "ASA" };
  const venue = { vname: "Organizer Club", venueId: structuralVenueId("Organizer Club", "Denver", "CO"), location: { city: "Denver", state: "CO" } };
  const db = {
    collection(name) {
      if (name === "venues") return { findOne: async () => venue };
      if (name === "associations") return { find: () => ({ toArray: async () => [{ AssocID: "ASA" }] }) };
      if (name === "shootGroups") return { findOne: async () => group };
      throw new Error(`Unexpected collection ${name}`);
    },
  };
  const Model = {
    db,
    find: () => ({ lean: async () => [] }),
    create: async candidate => { Model.created = structuredClone(candidate); },
  };
  const candidate = {
    sname: "Official ASA Stop", date: "2027-05-01", venueId: venue.venueId,
    shootId: structuralId("Official ASA Stop", "2027-05-01", venue.venueId),
    eventLocation: null, isVerified: false, isLeague: false,
    sanctioningAssociationIds: ["ASA"], group: structuredClone(group),
  };
  const result = await insertOnly(Model, { shootId: candidate.shootId }, candidate, "Shoot");
  assert.equal(result.inserted, true);
  assert.equal(Model.created.group.groupId, "asa-pro-am");
  assert.equal(Model.created.eventType, "destination");
});

test("insert-only strips Destination review diagnostics and verification evidence", async () => {
  const venue = { vname: "Organizer Club", venueId: structuralVenueId("Organizer Club", "Denver", "CO"), location: { city: "Denver", state: "CO" } };
  const db = { collection: name => ({ findOne: async () => name === "venues" ? venue : null }) };
  const Model = {
    db,
    find: () => ({ lean: async () => [] }),
    create: async candidate => { Model.created = structuredClone(candidate); },
  };
  const candidate = {
    sname: "The Vegas Shoot", date: "2027-02-01", venueId: venue.venueId,
    shootId: structuralId("The Vegas Shoot", "2027-02-01", venue.venueId),
    isVerified: false, isLeague: false, sanctioningAssociationIds: [], eventLocation: null,
    classificationEvidence: { entryFeeMin: 999, destinationIdentity: { identityId: "unverified" } },
  };
  const result = await insertOnly(Model, { shootId: candidate.shootId }, candidate, "Shoot");
  assert.equal(result.inserted, true);
  assert.equal(Model.created.eventType, "local");
  assert.equal("classificationEvidence" in Model.created, false);
  assert.equal("classificationReviewFlags" in Model.created, false);
});

test("collection processors classify complete and incomplete candidates and expose non-blocking flags", () => {
  const complete = fixture({ sname: "The Vegas Shoot", group: null, sanctioningAssociationIds: [] });
  const incomplete = fixture({ sname: "Unverified USAT Qualifier", venueId: null, shootId: undefined, group: null, sanctioningAssociationIds: [] });
  const processed = processShootCollections(
    [{ status: "valid", reasons: [], normalizedCandidate: complete }],
    [{ status: "needs_review", reasons: ["Missing organizer"], normalizedCandidate: incomplete }],
  );
  assert.equal(processed.validRecords.length, 1);
  assert.equal(processed.validRecords[0].normalizedCandidate.eventType, "local");
  assert.equal(processed.reviewRecords.length, 1);
  assert.equal(processed.reviewRecords[0].normalizedCandidate.eventType, "local");
  assert.equal(processed.destinationReviewRecords.length, 2);
  assert.ok(processed.destinationReviewRecords.every(record => record.flags.includes("destination_identity_unverified")));
});

test("Venue collection processor keeps invalid and incomplete identities in review", () => {
  const validVenue = { vname: "Club", location: { city: "Denver", state: "CO", lat: 39.7, lng: -104.9 } };
  const missingVenue = { vname: "Unresolved Host", location: { city: "TBD", state: "CO" } };
  const processed = processVenueCollections([validVenue], [{ status: "needs_review", reasons: ["Missing source ID"], normalizedCandidate: missingVenue }]);
  assert.equal(processed.validRecords.length, 1);
  assert.equal(processed.validRecords[0].venueId, structuralId("Club", "Denver", "CO"));
  assert.equal(processed.reviewRecords.length, 1);
  assert.equal(processed.reviewRecords[0].normalizedCandidate.venueId, null);
});
