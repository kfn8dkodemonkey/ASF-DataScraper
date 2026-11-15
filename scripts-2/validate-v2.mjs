import mongoose from "mongoose";
import ShootV2Schema from "./models/ShootV2Schema.mjs";
import { structuralId } from "./insert-only.mjs";
import { sourceAssociationShootId } from "./insert-only.mjs";

const Shoot = mongoose.model("V2ValidationShoot", ShootV2Schema);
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
  associationId: "NFAA",
  shootId: sourceAssociationShootId(validBase.sname, validBase.date, "NFAA"),
};
assert(new Shoot(associationBase).validateSync() == null,
  "A Shoot with one canonical Association organizer should validate");
assert(Boolean(new Shoot({ ...validBase, associationId: "NFAA" }).validateSync()),
  "A Shoot with both organizer references should fail validation");
assert(Boolean(new Shoot({ ...validBase, venueId: undefined }).validateSync()),
  "A Shoot without either organizer reference should fail validation");

console.log("V2 schema validation passed for Venue and Association organizers (synthetic fixtures only; no database connection).");
