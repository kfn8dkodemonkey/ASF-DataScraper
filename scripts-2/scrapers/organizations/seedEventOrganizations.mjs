import { runOrganizationSeed } from "../associations/association-seed-utils.mjs";

export const EVENT_ORGANIZATION_SEEDS = [
  {
    orgId: "TAC",
    orgName: "Total Archery Challenge",
    organizationType: "Event Organization",
    acronym: "TAC",
    membership: "",
    websiteUrl: "https://totalarcherychallenge.com/",
    logoUrl: "",
    scope: null,
    state: null,
    parentID: null,
    inheritsRulesFromParent: false,
    rulesUrl: null,
    isClaimed: false,
    accOwner: "",
    source: { name: "Total Archery Challenge", url: "https://totalarcherychallenge.com/", externalId: "TAC" },
  },
  {
    orgId: "R100",
    orgName: "R100 National Archery Tour",
    organizationType: "Event Organization",
    acronym: "R100",
    membership: "",
    websiteUrl: "https://www.r100.org/",
    logoUrl: "",
    scope: null,
    state: null,
    parentID: null,
    inheritsRulesFromParent: false,
    rulesUrl: null,
    isClaimed: false,
    accOwner: "",
    source: { name: "R100 National Archery Tour", url: "https://www.r100.org/", externalId: "R100" },
  },
];

export async function seedEventOrganizations(options = {}) {
  return runOrganizationSeed({ seedName: "event-organizations", records: EVENT_ORGANIZATION_SEEDS, ...options });
}
