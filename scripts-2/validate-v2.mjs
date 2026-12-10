import mongoose from "mongoose";
import ShootV2Schema from "./models/ShootV2Schema.mjs";
import VenueV2Schema from "./models/VenueV2Schema.mjs";
import OrganizationV2Schema from "./models/OrganizationV2Schema.mjs";
import ShootGroupV2Schema from "./models/ShootGroupV2Schema.mjs";
import { structuralId } from "./insert-only.mjs";
import { sourceOrganizationShootId } from "./insert-only.mjs";
import { NATIONAL_MASTERS } from "./scrapers/associations/seedNationalAssociations.mjs";
import { NASP_ASSOCIATION } from "./scrapers/associations/seedNaspAssociation.mjs";
import { EVENT_ORGANIZATION_SEEDS } from "./scrapers/organizations/seedEventOrganizations.mjs";
import { ARCHERY_PROGRAM_GROUPS } from "./scrapers/associations/seedArcheryProgramGroups.mjs";

const Shoot = mongoose.model("V2ValidationShoot", ShootV2Schema);
const Organization = mongoose.model("V2ValidationOrganization", OrganizationV2Schema);
const ShootGroup = mongoose.model("V2ValidationShootGroup", ShootGroupV2Schema);
const Venue = mongoose.model("V2ValidationVenue", VenueV2Schema);
const validBase = {
  sname: "Synthetic validation shoot",
  venueId: structuralId("Synthetic Range", "Denver", "CO"),
  date: "2027-01-01",
  sanctioningAssociationIds: [],
  source: { name: "synthetic fixture" },
};
validBase.shootId = structuralId(validBase.sname, validBase.date, validBase.venueId);

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const knownLocation = {
  name: "Synthetic range", city: "Denver", state: "CO", lat: 39.7392, lng: -104.9903,
};
assert(new Shoot({ ...validBase, eventLocation: knownLocation }).validateSync() == null,
  "A shoot with one geocoded location should validate");
assert(new Shoot({ ...validBase, eventLocation: null }).validateSync() == null,
  "A shoot with an unknown location should validate as null");
assert(Boolean(new Shoot({ ...validBase, eventLocation: { ...knownLocation, lat: null } }).validateSync()),
  "A location without coordinates should fail validation");
assert(Boolean(new Shoot({ ...validBase, eventLocation: [knownLocation, knownLocation] }).validateSync()),
  "A Shoot location must be a flat object, not an array");
const associationBase = {
  ...validBase,
  venueId: undefined,
  orgId: "NFAA",
  shootId: sourceOrganizationShootId(validBase.sname, validBase.date, "NFAA"),
};
assert(new Shoot(associationBase).validateSync() == null,
  "A Shoot with one canonical Organization organizer should validate");
assert(Boolean(new Shoot({ ...validBase, orgId: "NFAA" }).validateSync()),
  "A Shoot with both organizer references should fail validation");
assert(Boolean(new Shoot({ ...validBase, venueId: undefined }).validateSync()),
  "A Shoot without either organizer reference should fail validation");

const associationSeedRecords = [...NATIONAL_MASTERS, NASP_ASSOCIATION];
const organizationSeedRecords = [...associationSeedRecords, ...EVENT_ORGANIZATION_SEEDS];
for (const record of organizationSeedRecords) assert(new Organization(record).validateSync() == null, `Organization seed ${record.orgId} must validate`);
for (const group of ARCHERY_PROGRAM_GROUPS) assert(new ShootGroup(group).validateSync() == null, `ShootGroup ${group.groupId} must validate`);
assert(VenueV2Schema.options.collection === "venues", "Venue schema must bind to venues");
assert(OrganizationV2Schema.options.collection === "organizations", "Organization schema must bind to organizations");
assert(ShootGroupV2Schema.options.collection === "shootGroups", "ShootGroup schema must bind to shootGroups");

console.log("V2 schema validation passed for Venue, Organization, Shoot, and ShootGroup schemas; canonical seeds and program groups validate (synthetic fixtures only; no database connection).");
