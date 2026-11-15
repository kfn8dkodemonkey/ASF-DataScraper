import mongoose from "mongoose";

const isHttpUrl = value => {
  if (typeof value !== "string" || !value.trim()) return false;
  try { return ["http:", "https:"].includes(new URL(value).protocol); }
  catch { return false; }
};

/** Preserve legacy source URLs and support named rulebooks when a source gives a title. */
export function isValidRuleBookEntry(entry) {
  if (typeof entry === "string") return isHttpUrl(entry);
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  return typeof entry.ruleName === "string" && Boolean(entry.ruleName.trim())
    && isHttpUrl(entry.rulebookUrl)
    && Object.keys(entry).every(key => key === "ruleName" || key === "rulebookUrl");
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
    // Existing approved catalogs store bare URLs; source-titled rulebooks may
    // use { ruleName, rulebookUrl }. Do not manufacture names for URL-only data.
    ruleBooks: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
      validate: {
        validator: entries => Array.isArray(entries) && entries.every(isValidRuleBookEntry),
        message: "ruleBooks entries must be source URLs or { ruleName, rulebookUrl } records",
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
