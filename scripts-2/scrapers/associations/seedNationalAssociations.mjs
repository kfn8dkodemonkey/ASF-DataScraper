import { runAssociationSeed } from "./association-seed-utils.mjs";

export const NATIONAL_MASTERS = [
  {
    AssocID: "NFAA",
    assocName: "National Field Archery Association",
    acronym: "NFAA",
    membership: "https://www.nfaausa.com/membership",
    websiteUrl: "https://www.nfaausa.com",
    logoUrl: "",
    scope: "National",
    state: null,
    parentID: null,
    inheritsRulesFromParent: false,
    ruleBooks: [
      "https://nfaausa.com/files/2026-27-nfaa-constitution-amp-by-laws-270126192212.pdf",
      "https://nfaausa.com/files/nfaa-by-laws-article-i-and-article-ii-030126001630.pdf",
      "https://nfaausa.com/files/appendix-5-nfaa-divisions-style-nomenclature-030126001612.pdf",
      "https://nfaausa.com/files/appendix-4-staking-and-target-guide-190224170751.pdf",
      "https://nfaausa.com/files/appendix-6-animal-round-target-190224170731.pdf",
    ],
    source: { name: "National Field Archery Association", url: "https://www.nfaausa.com", externalId: "NFAA" },
  },
  {
    AssocID: "USA_ARCHERY",
    assocName: "USA Archery",
    acronym: "USA_ARCHERY",
    membership: "https://www.usarchery.org",
    websiteUrl: "https://www.usarchery.org",
    logoUrl: "",
    scope: "National",
    state: null,
    parentID: null,
    inheritsRulesFromParent: false,
    ruleBooks: [
      "https://www.usarchery.org/events/rules",
      "https://www.worldarchery.sport/rulebook",
      "https://www.usarchery.org/resources/age-classes-290419154325.pdf",
      "https://www.usarchery.org/resource-center/events/all",
      "https://www.usarchery.org/resource-center/USA-archery-policies-and-forms/usa-archery-code-of-conduct",
    ],
    source: { name: "USA Archery", url: "https://www.usarchery.org", externalId: "USA_ARCHERY" },
  },
  {
    AssocID: "ASA",
    assocName: "Archery Shooters Association",
    acronym: "ASA",
    membership: "https://asaarchery.com",
    websiteUrl: "https://asaarchery.com",
    logoUrl: "",
    scope: "National",
    state: null,
    parentID: null,
    inheritsRulesFromParent: false,
    ruleBooks: [
      "https://asaarchery.com/rules/asa-pro-am-rules/",
      "https://asaarchery.com/wp-content/uploads/2025/01/2025-ASA-Federation-Rules.pdf",
      "https://asaarchery.com/rules/",
    ],
    source: { name: "Archery Shooters Association", url: "https://asaarchery.com", externalId: "ASA" },
  },
  {
    AssocID: "IBO",
    assocName: "International Bowhunting Organization",
    acronym: "IBO",
    membership: "https://iboarchery.com",
    websiteUrl: "https://iboarchery.com",
    logoUrl: "",
    scope: "National",
    state: null,
    parentID: null,
    inheritsRulesFromParent: false,
    ruleBooks: [
      "https://iboarchery.com/rules-and-regulations",
      "https://iboarchery.com/wp-content/uploads/IBO26_Yearbook-VII.pdf",
    ],
    source: { name: "International Bowhunting Organization", url: "https://iboarchery.com", externalId: "IBO" },
  },
];

export async function seedNationalAssociations(options = {}) {
  return runAssociationSeed({ seedName: "national-associations", records: NATIONAL_MASTERS, ...options });
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  seedNationalAssociations().catch((error) => {
    console.error(`National Association seed failed: ${error.message}`);
    process.exitCode = 1;
  });
}
