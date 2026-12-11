import { runAssociationSeed } from "./association-seed-utils.mjs";
import { ASSOCIATION_RULES_URLS } from "./association-rules-policy.mjs";

export const NATIONAL_MASTERS = [
  {
    orgId: "NFAA",
    orgName: "National Field Archery Association",
    organizationType: "Association",
    isClaimed: false,
    accOwner: "",
    acronym: "NFAA",
    membership: "https://www.nfaausa.com/membership",
    websiteUrl: "https://www.nfaausa.com",
    logoUrl: "",
    scope: "National",
    state: null,
    parentID: null,
    inheritsRulesFromParent: false,
    rulesUrl: ASSOCIATION_RULES_URLS.NFAA,
    source: { name: "National Field Archery Association", url: "https://www.nfaausa.com", externalId: "NFAA" },
  },
  {
    orgId: "USA_ARCHERY",
    orgName: "USA Archery",
    organizationType: "Association",
    isClaimed: false,
    accOwner: "",
    acronym: "USA_ARCHERY",
    membership: "https://www.usarchery.org",
    websiteUrl: "https://www.usarchery.org",
    logoUrl: "",
    scope: "National",
    state: null,
    parentID: null,
    inheritsRulesFromParent: false,
    rulesUrl: ASSOCIATION_RULES_URLS.USA_ARCHERY,
    source: { name: "USA Archery", url: "https://www.usarchery.org", externalId: "USA_ARCHERY" },
  },
  {
    orgId: "ASA",
    orgName: "Archery Shooters Association",
    organizationType: "Association",
    isClaimed: false,
    accOwner: "",
    acronym: "ASA",
    membership: "https://asaarchery.com",
    websiteUrl: "https://asaarchery.com",
    logoUrl: "",
    scope: "National",
    state: null,
    parentID: null,
    inheritsRulesFromParent: false,
    rulesUrl: ASSOCIATION_RULES_URLS.ASA,
    source: { name: "Archery Shooters Association", url: "https://asaarchery.com", externalId: "ASA" },
  },
  {
    orgId: "IBO",
    orgName: "International Bowhunting Organization",
    organizationType: "Association",
    isClaimed: false,
    accOwner: "",
    acronym: "IBO",
    membership: "https://iboarchery.com",
    websiteUrl: "https://iboarchery.com",
    logoUrl: "",
    scope: "National",
    state: null,
    parentID: null,
    inheritsRulesFromParent: false,
    rulesUrl: ASSOCIATION_RULES_URLS.IBO,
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
