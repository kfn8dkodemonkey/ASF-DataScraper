import mongoose from "mongoose";
import { isValidShootId } from "../shoot-id.mjs";

export const V2_GROUP_TYPES = [
  "league",
  "series",
  "destination",
  "assocLeague",
  "assocSeries",
  "assocCircuit",
  "localLeague",
  "localSeries",
  "localCircuit",
  "TAC",
  "R100",
  "ASA Pro/Am",
  "IBO Triple Crown",
];

const EventLocationSchema = new mongoose.Schema(
  {
    name: { type: String, default: null, trim: true },
    address: { type: String, default: null },
    city: { type: String, required: true, trim: true },
    state: { type: String, required: true, trim: true },
    zip: { type: String, default: null },
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
  },
  { _id: false }
);

const GroupSchema = new mongoose.Schema(
  {
    groupId: { type: String, required: true, trim: true },
    groupName: { type: String, required: true, trim: true },
    groupType: {
      type: String,
      enum: [...V2_GROUP_TYPES, null],
      default: null,
    },
    ownerAssociationId: { type: String, default: null, trim: true },
  },
  { _id: false }
);

const ScheduleEntrySchema = new mongoose.Schema(
  {
    date: {
      type: String,
      default: undefined,
      validate: { validator: value => value == null || isIsoDate(value), message: "schedule date must use YYYY-MM-DD" },
    },
    label: { type: String, required: true, trim: true },
    startTime: { type: String, default: undefined, validate: { validator: value => value == null || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value), message: "schedule startTime must use local HH:mm" } },
    endTime: { type: String, default: undefined, validate: { validator: value => value == null || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value), message: "schedule endTime must use local HH:mm" } },
  },
  { _id: false, strict: "throw" }
);

ScheduleEntrySchema.pre("validate", function (next) {
  if (!this.startTime && !this.endTime) this.invalidate("startTime", "A schedule entry requires a valid startTime or endTime");
  next();
});

function isIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value;
}

const ShootV2Schema = new mongoose.Schema(
  {
    shootId: { type: String, required: true, unique: true, trim: true, validate: { validator(value) { return isValidShootId(value, this); }, message: "shootId must use the event name, date, and exactly one typed organizer identity, with an optional positive multi-location suffix" } },
    sname: { type: String, required: true, trim: true },
    // venueId always identifies the organizing Venue, never the event site.
    venueId: { type: String, default: undefined, trim: true },
    // associationId identifies the organizing Association, independently of
    // sanctioningAssociationIds and group.ownerAssociationId.
    associationId: { type: String, default: undefined, trim: true },
    date: {
      type: String,
      required: true,
      validate: { validator: isIsoDate, message: "date must use YYYY-MM-DD" },
    },
    endDate: {
      type: String,
      default: null,
      validate: {
        validator: value => value == null || isIsoDate(value),
        message: "endDate must use YYYY-MM-DD",
      },
    },
    eventType: { type: String, enum: ["local", "state", "regional", "destination"], default: undefined },
    durationDays: { type: Number, min: 1, default: null },
    isDestination: { type: Boolean, default: false },
    isVerified: { type: Boolean, default: false },
    isLeague: { type: Boolean, default: false },
    description: { type: String, default: undefined, trim: true },
    shootType: { type: [String], default: undefined },
    shootFormat: { type: [String], default: undefined },
    entryFee: { type: String, default: undefined, trim: true },
    registrationUrl: { type: String, default: undefined, trim: true },
    schedule: { type: [ScheduleEntrySchema], default: undefined },
    // One Shoot is one occurrence at one physical site. Distinct program stops
    // remain separate Shoot documents sharing the same group.
    eventLocation: { type: EventLocationSchema, default: null },
    // Optional grouping. A series/league group can contain shoots with mixed
    // isDestination values; that flag routes each Shoot independently.
    group: { type: GroupSchema, default: null },
    // Values must be canonical Association.AssocID references, not acronyms.
    sanctioningAssociationIds: { type: [String], default: [] },
    source: {
      name: { type: String, default: null },
      url: { type: String, default: null },
      externalId: { type: String, default: null },
      relatedUrls: { type: [String], default: [] },
      lastSeenAt: { type: Date, default: null },
    },
  },
  {
    collection: "shoots",
    strict: "throw",
    timestamps: true,
  }
);

ShootV2Schema.pre("validate", function (next) {
  const hasVenueOrganizer = typeof this.venueId === "string" && Boolean(this.venueId.trim());
  const hasAssociationOrganizer = typeof this.associationId === "string" && Boolean(this.associationId.trim());
  if (hasVenueOrganizer === hasAssociationOrganizer) {
    this.invalidate("venueId", "Exactly one organizing Venue venueId or Association associationId is required");
    this.invalidate("associationId", "Exactly one organizing Venue venueId or Association associationId is required");
  }
  if (this.endDate && this.date && this.endDate < this.date) {
    this.invalidate("endDate", "endDate cannot be earlier than date");
  }
  // Legacy stored Shoots may not have eventType; keep them valid without migration.
  if (this.eventType != null && this.isDestination !== (this.eventType === "destination")) {
    this.invalidate("isDestination", "isDestination must match eventType === destination");
  }
  if (this.isVerified !== false) this.invalidate("isVerified", "New scraper Shoots must start with isVerified:false");
  if (typeof this.isLeague !== "boolean") this.invalidate("isLeague", "New scraper Shoots must set isLeague to a Boolean");
  if (this.isClaimed !== undefined) this.invalidate("isClaimed", "Shoot records must not include isClaimed");
  next();
});

export default ShootV2Schema;
