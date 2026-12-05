import mongoose from "mongoose";

const DOCUMENT_EXTENSION = /\.(?:pdf|doc|docx|odt|rtf|ppt|pptx|odp|xls|xlsx|ods|csv|zip|7z|rar)(?:$|[/?#&])/i;

/** A rulesUrl is a webpage link; official-site verification happens in the shared policy. */
export function isValidRulesUrl(value) {
  if (value === null || value === undefined) return true;
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return false;
    const decodedUrl = decodeURIComponent(url.href);
    return !DOCUMENT_EXTENSION.test(decodedUrl);
  } catch {
    return false;
  }
}

// V2 validation model for the existing canonical associations collection.
// Field names and collection remain compatible with the established catalog.
const AssociationV2Schema = new mongoose.Schema(
  {
    AssocID: { type: String, required: true, unique: true, trim: true },
    assocName: { type: String, default: "", trim: true },
    acronym: { type: String, required: true, trim: true },
    membership: { type: String, default: "" },
    websiteUrl: { type: String, default: "" },
    logoUrl: { type: String, default: "" },
    scope: { type: String, enum: ["Global", "National", "State", "Local"], default: "National" },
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
    source: {
      name: { type: String, default: null },
      url: { type: String, default: null },
      externalId: { type: String, default: null },
    },
  },
  {
    collection: "associations",
    strict: "throw",
    timestamps: true,
  }
);

export default AssociationV2Schema;
