import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import AssociationV2Schema from "./models/AssociationV2Schema.mjs";
import { NATIONAL_MASTERS } from "./scrapers/associations/seedNationalAssociations.mjs";
import { NASP_ASSOCIATION } from "./scrapers/associations/seedNaspAssociation.mjs";
import { EVENT_ORGANIZATION_SEEDS } from "./scrapers/organizations/seedEventOrganizations.mjs";
import { associationRulesReviewReasons, validateAssociation } from "./scrapers/associations/association-seed-utils.mjs";
import { ASSOCIATION_RULES_URLS, isVerifiedAssociationRulesUrl } from "./scrapers/associations/association-rules-policy.mjs";
import { isValidRulesUrl } from "./models/AssociationV2Schema.mjs";
import ShootV2Schema from "./models/ShootV2Schema.mjs";
import VenueV2Schema from "./models/VenueV2Schema.mjs";
import { sourceAssociationShootId, structuralVenueId } from "./insert-only.mjs";

const Association = mongoose.model("AssociationSeedSchemaCompatibilityTest", AssociationV2Schema);
const APPROVED_IDS = ["NFAA", "USA_ARCHERY", "ASA", "IBO", "NASP"];

test("all five approved Association seeds use their official rules landing page", () => {
  const records = [...NATIONAL_MASTERS, NASP_ASSOCIATION];
  assert.deepEqual(records.map(record => record.orgId), APPROVED_IDS);

  for (const record of records) {
    assert.deepEqual(validateAssociation(record), []);
    assert.equal(record.rulesUrl, ASSOCIATION_RULES_URLS[record.orgId]);
    assert.deepEqual(associationRulesReviewReasons(record), []);
    assert.equal(Object.hasOwn(record, "ruleBooks"), false);
    assert.equal(Object.hasOwn(record, "source"), true);
    assert.equal(Object.hasOwn(record, "isVerified"), false);
    assert.equal(record.isClaimed, false);
    assert.equal(record.organizationType, "Association");

    const document = new Association(record);
    assert.equal(document.validateSync(), undefined, record.orgId);
    assert.deepEqual(document.source.toObject(), record.source);
    assert.equal(document.rulesUrl, record.rulesUrl);
  }
});

test("TAC and R100 are seeded as unclaimed Event Organizations, not Associations", () => {
  assert.deepEqual(EVENT_ORGANIZATION_SEEDS.map(record => record.orgId), ["TAC", "R100"]);
  for (const record of EVENT_ORGANIZATION_SEEDS) {
    assert.equal(record.organizationType, "Event Organization");
    assert.equal(record.isClaimed, false);
    assert.deepEqual(validateAssociation(record), []);
    assert.equal(new Association(record).validateSync(), undefined);
  }
});

test("rulesUrl accepts HTTPS landing pages and null while rejecting invalid or downloadable URLs", () => {
  for (const url of [
    "https://example.org/rules",
    "https://example.org/rules/?version=2#current",
    null,
    undefined,
  ]) assert.equal(isValidRulesUrl(url), true, String(url));

  for (const url of [
    "http://example.org/rules",
    "not a URL",
    "ftp://example.org/rules",
    "https://example.org/rules.pdf",
    "https://example.org/download?file=rules.PDF#download",
    "https://example.org/files/rules%2Epdf?download=1",
    "https://example.org/rules.docx",
    "https://example.org/rules.xlsx",
  ]) assert.equal(isValidRulesUrl(url), false, url);
});

test("strict V2 Association schema rejects the removed ruleBooks field", () => {
  const record = { ...NASP_ASSOCIATION, ruleBooks: ["https://example.org/rules"] };
  assert.match(validateAssociation(record).join(" "), /ruleBooks is no longer supported/);
  assert.throws(() => new Association(record), /ruleBooks/);
});

test("unverified and missing rules pages are flagged for review without making null invalid", () => {
  const unknown = { ...NASP_ASSOCIATION, rulesUrl: "https://naspschools.org/" };
  assert.deepEqual(validateAssociation(unknown), []);
  assert.match(associationRulesReviewReasons(unknown).join(" "), /not in the approved/);

  const missing = { ...NASP_ASSOCIATION, rulesUrl: null };
  assert.deepEqual(validateAssociation(missing), []);
  assert.match(associationRulesReviewReasons(missing).join(" "), /No verified official/);
  assert.equal(isVerifiedAssociationRulesUrl("NASP", "https://naspschools.org/"), false);
});

test("Association catalog identifiers remain unchanged for Shoot and Venue references", () => {
  const records = [...NATIONAL_MASTERS, NASP_ASSOCIATION];
  assert.deepEqual(records.map(record => record.orgId), ["NFAA", "USA_ARCHERY", "ASA", "IBO", "NASP"]);
  for (const record of records) {
    const document = new Association(record);
    assert.equal(document.validateSync(), undefined, record.orgId);
  }
});

test("existing Shoot and Venue Association relationship fields remain valid", () => {
  const Shoot = mongoose.model("AssociationRulesShootCompatibilityTest", ShootV2Schema);
  const Venue = mongoose.model("AssociationRulesVenueCompatibilityTest", VenueV2Schema);
  const shoot = new Shoot({
    shootId: sourceAssociationShootId("Catalog Compatibility", "2027-01-01", "NFAA"),
    sname: "Catalog Compatibility",
    orgId: "NFAA",
    date: "2027-01-01",
    eventLocation: null,
    sanctioningAssociationIds: ["NFAA"],
  });
  const venueId = structuralVenueId("Compatibility Archery Club", "Denver", "CO");
  const venue = new Venue({
    venueId,
    vname: "Compatibility Archery Club",
    venueType: "Club",
    location: { city: "Denver", state: "CO", lat: 39.7392, lng: -104.9903 },
    sanctioningAssociationIds: ["NFAA"],
  });
  assert.equal(shoot.validateSync(), undefined);
  assert.deepEqual(shoot.sanctioningAssociationIds, ["NFAA"]);
  assert.equal(venue.validateSync(), undefined);
  assert.deepEqual(venue.sanctioningAssociationIds, ["NFAA"]);
});
