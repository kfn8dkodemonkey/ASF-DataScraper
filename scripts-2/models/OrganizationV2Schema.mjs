import mongoose from "mongoose";
import { isValidRulesUrl } from "./rules-url.mjs";

const OrganizationV2Schema = new mongoose.Schema(
  {
    orgId: { type: String, required: true, unique: true, trim: true },
    orgName: { type: String, required: true, trim: true },
    organizationType: { type: String, required: true, enum: ["Association", "Event Organization"] },
    acronym: { type: String, default: "", trim: true },
    membership: { type: String, default: "" },
    websiteUrl: { type: String, default: "" },
    logoUrl: { type: String, default: "" },
    scope: { type: String, enum: ["Global", "National", "State", "Local", null], default: null },
    state: { type: String, default: null },
    parentID: { type: String, default: null },
    inheritsRulesFromParent: { type: Boolean, default: false },
    rulesUrl: {
      type: String,
      default: null,
      trim: true,
      validate: {
        validator: isValidRulesUrl,
        message: "rulesUrl must be a verified HTTPS webpage URL or null; document downloads are not allowed",
      },
    },
    isClaimed: { type: Boolean, required: true, default: false },
    accOwner: { type: String, default: "", trim: true },
    contact: {
      phone: { type: String, default: null },
      email: { type: String, default: null },
      website: { type: String, default: null },
      socials: { type: [{ name: { type: String, default: null }, url: { type: String, default: null } }], default: [] },
    },
    source: {
      name: { type: String, default: null },
      url: { type: String, default: null },
      externalId: { type: String, default: null },
    },
  },
  { collection: "organizations", strict: "throw", timestamps: true }
);

OrganizationV2Schema.pre("validate", function (next) {
  if (this.organizationType === "Association" && !this.acronym?.trim()) {
    this.invalidate("acronym", "Association organizations require an acronym");
  }
  if (this.organizationType === "Event Organization" && (this.parentID || this.inheritsRulesFromParent)) {
    this.invalidate("parentID", "Event Organizations cannot use Association affiliation fields");
  }
  next();
});

export default OrganizationV2Schema;
