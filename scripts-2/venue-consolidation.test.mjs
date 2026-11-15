import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import VenueV2Schema from "./models/VenueV2Schema.mjs";
import { structuralVenueId } from "./insert-only.mjs";
import { consolidateVenueCandidates, processVenueCandidate } from "./shoot-processing.mjs";

function venue(overrides = {}) {
  const vname = "Pine Hill Archery Club";
  const location = { address: "10 Range Road", city: "Danville", state: "IN", zip: "46122", lat: 39.76, lng: -86.52 };
  return {
    venueId: structuralVenueId(vname, location.city, location.state), vname,
    isClaimed: false, accOwner: "", venueType: "Club", location,
    contact: { phone: null, email: null, website: null, socials: [] },
    sanctioningAssociationIds: [], rangeType: [],
    source: { name: "Source One", url: "https://one.example/venues", externalId: "one-1" },
    ...overrides,
  };
}

test("matching source-confirmed candidates merge complementary fields and provenance", () => {
  const first = venue({ rangeType: ["Indoor"], sanctioningAssociationIds: ["NFAA"] });
  const second = venue({
    location: { ...venue().location, lat: null, lng: null },
    contact: { phone: "555-0100", email: "club@example.org", website: null, socials: [] },
    sanctioningAssociationIds: ["ASA"], rangeType: ["3D"],
    source: { name: "Source Two", url: "https://two.example/venues", externalId: "two-7" },
  });
  const result = consolidateVenueCandidates([first, second]);
  assert.equal(result.validRecords.length, 1);
  assert.equal(result.reviewRecords.length, 0);
  assert.equal(result.consolidatedCount, 1);
  const candidate = result.validRecords[0];
  assert.deepEqual(candidate.sanctioningAssociationIds, ["NFAA", "ASA"]);
  assert.deepEqual(candidate.rangeType, ["Indoor", "3D"]);
  assert.equal(candidate.contact.phone, "555-0100");
  assert.equal(candidate.contact.email, "club@example.org");
  assert.deepEqual(candidate.source.relatedSources, [{ name: "Source Two", url: "https://two.example/venues", externalId: "two-7" }]);
  assert.equal(candidate.location.lat, 39.76);
  assert.equal(candidate.isClaimed, false);
  assert.equal(Object.hasOwn(candidate, "isVerified"), false);
  const Model = mongoose.model("VenueConsolidationSchemaTest", VenueV2Schema);
  assert.equal(new Model(candidate).validateSync(), undefined);
});

test("matching canonical IDs with address or Venue type conflicts remain separate review records", () => {
  const first = venue();
  const addressConflict = venue({ location: { ...venue().location, address: "99 Other Road" } });
  const typeConflict = venue({ venueType: "Range" });
  const result = consolidateVenueCandidates([first, addressConflict, typeConflict]);
  assert.equal(result.validRecords.length, 0);
  assert.equal(result.reviewRecords.length, 3);
  assert.ok(result.reviewRecords.every(record => record.status === "needs_review"));
  assert.ok(result.reviewRecords[0].reasons[0].includes("street address"));
  assert.ok(result.reviewRecords[0].reasons[0].includes("venueType"));
});

test("a source-confirmed Range facility complements an organization type", () => {
  const club = venue({ venueType: "Club", rangeType: [], amenities: ["Pro shop"] });
  const range = venue({
    venueType: "Range",
    rangeType: ["Indoor", "3D"],
    amenities: ["Restrooms"],
    source: { name: "NFAA Range Finder", url: "https://ranges.example", externalId: "r-1" },
  });
  const result = consolidateVenueCandidates([club, range]);
  assert.equal(result.consolidatedCount, 1);
  assert.equal(result.reviewRecords.length, 0);
  const [candidate] = result.validRecords;
  assert.equal(candidate.venueType, "Club");
  assert.deepEqual(candidate.rangeType, ["Indoor", "3D"]);
  assert.deepEqual(candidate.amenities, ["Pro shop", "Restrooms"]);
  assert.equal(candidate.source.relatedSources.length, 1);
  assert.equal(candidate.isClaimed, false);
  const Model = mongoose.model("VenueFacilitySchemaTest", VenueV2Schema);
  assert.equal(new Model(candidate).validateSync(), undefined);
});

test("Venue schema accepts only the approved organization types and range types", () => {
  const Model = mongoose.model("VenueTypesSchemaTest", VenueV2Schema);
  for (const venueType of ["Club", "Pro Shop", "Range", "Sporting Goods Store"]) {
    assert.equal(new Model(venue({ venueType })).validateSync(), undefined, venueType);
  }
  assert.ok(new Model(venue({ venueType: "Association" })).validateSync());
  assert.ok(new Model(venue({ rangeType: ["Indoor", "Unknown range"] })).validateSync());
  const normalized = venue({ amenities: ["  Restrooms ", "Restrooms", "Covered shooting line"] });
  assert.deepEqual(processVenueCandidate(normalized).candidate.amenities, ["Restrooms", "Covered shooting line"]);
  assert.equal(processVenueCandidate(venue({ amenities: "guessed amenity" })).status, "needs_review");
  assert.equal(processVenueCandidate(venue({ rangeType: ["Unverified type"] })).status, "needs_review");
});

test("unique candidates with missing required geocoding remain in review", () => {
  const candidate = venue({ location: { ...venue().location, lat: null, lng: null } });
  const result = consolidateVenueCandidates([candidate]);
  assert.equal(result.validRecords.length, 0);
  assert.equal(result.reviewRecords.length, 1);
  assert.ok(result.reviewRecords[0].reasons.some(reason => reason.includes("numeric coordinates")));
});
