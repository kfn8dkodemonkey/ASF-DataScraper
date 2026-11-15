import mongoose from "mongoose";

export const V2_VENUE_TYPES = ["Club", "Pro Shop", "Range", "Sporting Goods Store"];
export const V2_RANGE_TYPES = ["Indoor", "Outdoor Target", "Outdoor Field", "3D"];
const structuralId = (...parts) => parts.map(value => String(value ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase().replace(/[^a-z0-9]/g, "")).join("");

const BaseLocationSchema = new mongoose.Schema(
  {
    address: { type: String, default: null },
    city: { type: String, default: null },
    state: { type: String, default: null },
    zip: { type: String, default: null },
    lat: { type: Number, default: null },
    lng: { type: Number, default: null },
  },
  { _id: false }
);

const ContactSchema = new mongoose.Schema(
  {
    phone: { type: String, default: null },
    email: { type: String, default: null },
    website: { type: String, default: null },
    socials: {
      type: [
        {
          name: { type: String, default: null },
          url: { type: String, default: null },
        },
      ],
      default: [],
    },
  },
  { _id: false }
);

const RelatedVenueSourceSchema = new mongoose.Schema(
  {
    name: { type: String, default: null },
    url: { type: String, default: null },
    externalId: { type: String, default: null },
  },
  { _id: false }
);

const VenueSourceSchema = new mongoose.Schema(
  {
    name: { type: String, default: null },
    url: { type: String, default: null },
    externalId: { type: String, default: null },
    relatedExternalIds: { type: [String], default: [] },
    relatedSources: { type: [RelatedVenueSourceSchema], default: [] },
  },
  { _id: false }
);

const VenueV2Schema = new mongoose.Schema(
  {
    venueId: { type: String, required: true, unique: true, trim: true, validate: { validator(value) { const identityName = this.vname?.trim(); return Boolean(identityName && this.location?.city?.trim() && this.location?.state?.trim()) && !/^(?:tbd|unknown|n\/a)$/i.test(`${this.location.city} ${this.location.state}`) && value === structuralId(identityName, this.location.city, this.location.state); }, message: "venueId requires and must equal the cleaned lowercase Venue name + city + state" } },
    vname: { type: String, required: true, trim: true },
    isClaimed: { type: Boolean, default: false },
    // Legacy Venue field for the person responsible for the organization's account.
    accOwner: { type: String, default: "", trim: true },
    venueType: {
      type: String,
      enum: [...V2_VENUE_TYPES, null],
      default: null,
    },
    // The organization's base address. This is not automatically a shoot site.
    location: { type: BaseLocationSchema, default: null },
    contact: { type: ContactSchema, default: () => ({}) },
    // Canonical Association.AssocID values associated with this Venue.
    sanctioningAssociationIds: { type: [String], default: [] },
    rangeType: { type: [{ type: String, enum: V2_RANGE_TYPES }], default: [] },
    amenities: { type: [{ type: String, trim: true }], default: [] },
    // Preserve source identity when same-venue candidates are consolidated.
    source: { type: VenueSourceSchema, default: () => ({}) },
  },
  {
    collection: "venues",
    strict: "throw",
    timestamps: true,
  }
);

VenueV2Schema.pre("validate", function (next) {
  const location = this.location;
  const hasCityState = location?.city?.trim() && location?.state?.trim()
    && !/^(tbd|unknown|n\/a)$/i.test(`${location.city} ${location.state}`);
  if (hasCityState && (!Number.isFinite(location.lat) || !Number.isFinite(location.lng))) {
    this.invalidate("location", "Known Venue city and state require numeric geocoded coordinates");
  }
  next();
});

export default VenueV2Schema;
