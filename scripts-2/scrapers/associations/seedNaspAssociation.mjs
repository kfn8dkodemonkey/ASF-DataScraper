import { runAssociationSeed } from "./association-seed-utils.mjs";

export const NASP_ASSOCIATION = {
  AssocID: "NASP",
  assocName: "National Archery in the Schools Program",
  acronym: "NASP",
  membership: "https://www.naspschools.org/",
  websiteUrl: "https://www.naspschools.org/",
  logoUrl: "",
  scope: "National",
  state: null,
  parentID: null,
  inheritsRulesFromParent: false,
  ruleBooks: ["https://nasptournaments.org/rules/default.aspx"],
  source: {
    name: "National Archery in the Schools Program",
    url: "https://www.naspschools.org/",
    externalId: "NASP",
  },
};

export async function seedNaspAssociation(options = {}) {
  return runAssociationSeed({ seedName: "nasp-association", records: [NASP_ASSOCIATION], ...options });
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  seedNaspAssociation().catch((error) => {
    console.error(`NASP Association seed failed: ${error.message}`);
    process.exitCode = 1;
  });
}
