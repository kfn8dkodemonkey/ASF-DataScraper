const titlePattern = pattern => new RegExp(pattern, "i");

/**
 * Standalone approved destination tournaments. A name match never suffices:
 * adapters must tie a verified official detail page and its stable source ID
 * to the allowlist identity. Canonical program group relationships are handled
 * separately in event-classifier.mjs.
 */
export const DESTINATION_ALLOWLIST = Object.freeze([
  {
    identityId: "the-vegas-shoot",
    designation: "destination",
    tournamentName: "The Vegas Shoot",
    officialOrganizer: "NFAA Foundation",
    officialSourceUrl: "https://www.thevegasshoot.com/",
    sourceHosts: ["thevegasshoot.com"],
    titlePattern: titlePattern("\\bvegas shoot\\b"),
    matchingRequirements: ["officialDetailVerified", "officialEventId equals source.externalId", "officialSourceUrl is linked to source metadata", "official detail path and host match"],
  },
  {
    identityId: "nfaa-national-championship",
    designation: "destination",
    tournamentName: "NFAA National Championship",
    officialOrganizer: "National Field Archery Association",
    officialSourceUrl: "https://nfaausa.com/events/",
    sourceHosts: ["nfaausa.com"],
    titlePattern: titlePattern("\\bnfaa\\b.*\\bnational\\b.*\\b(championship|tournament)\\b"),
    matchingRequirements: ["officialDetailVerified", "officialEventId equals source.externalId", "officialSourceUrl is linked to source metadata", "official detail path and host match", "official title identifies an NFAA national tournament"],
  },
  {
    identityId: "nfaa-marked-3d-national",
    designation: "destination",
    tournamentName: "NFAA Marked 3D National Championships",
    officialOrganizer: "National Field Archery Association",
    officialSourceUrl: "https://nfaausa.com/events/",
    sourceHosts: ["nfaausa.com"],
    titlePattern: titlePattern("\\bmarked 3d national championships?\\b"),
    matchingRequirements: ["officialDetailVerified", "officialEventId equals source.externalId", "officialSourceUrl is linked to source metadata", "official detail path and host match", "official title identifies the tournament"],
  },
  {
    identityId: "ibo-world-championship",
    designation: "destination",
    tournamentName: "IBO World Championship",
    officialOrganizer: "International Bowhunting Organization",
    officialSourceUrl: "https://iboarchery.com/",
    sourceHosts: ["iboarchery.com"],
    titlePattern: titlePattern("\\bibo world championship\\b"),
    matchingRequirements: ["officialDetailVerified", "officialEventId equals source.externalId", "officialSourceUrl is linked to source metadata", "official detail path and host match", "official title identifies the tournament"],
  },
  {
    identityId: "usa-archery-usat-qualifier-series",
    designation: "destination",
    tournamentName: "USA Archery USAT Qualifier Series event",
    officialOrganizer: "USA Archery",
    officialSourceUrl: "https://www.usarchery.org/events/national-tournaments/usat-qualifier-series-events",
    sourceHosts: ["usarchery.org"],
    programLabel: "USA Archery USAT Qualifier Series",
    matchingRequirements: ["officialDetailVerified", "officialEventId equals source.externalId", "officialSourceUrl is linked to source metadata", "official detail path and host match", "official program label is confirmed"],
  },
  {
    identityId: "usa-archery-us-open",
    designation: "destination",
    tournamentName: "USA Archery U.S. Open",
    officialOrganizer: "USA Archery",
    officialSourceUrl: "https://www.usarchery.org/events/national-tournaments",
    sourceHosts: ["usarchery.org"],
    titlePattern: titlePattern("\\b(u\\.?s\\.? open|united states open)\\b"),
    matchingRequirements: ["officialDetailVerified", "officialEventId equals source.externalId", "officialSourceUrl is linked to source metadata", "official detail path and host match", "official title identifies the tournament"],
  },
]);

const nonEmpty = value => typeof value === "string" && value.trim().length > 0;

function linkedOfficialUrl(candidate, url) {
  return candidate?.source?.url === url
    || (Array.isArray(candidate?.source?.relatedUrls) && candidate.source.relatedUrls.includes(url));
}

/** Return an allowlist identity only when its official-source evidence matches. */
export function matchStandaloneDestination(candidate = {}, evidence = {}) {
  const identity = evidence.destinationIdentity || evidence.officialEventDetail;
  if (!identity || typeof identity !== "object" || identity.officialDetailVerified !== true
      || !nonEmpty(identity.officialEventId)
      || !nonEmpty(identity.officialSourceUrl)) return null;

  for (const entry of DESTINATION_ALLOWLIST) {
    if ((identity.identityId != null && identity.identityId !== entry.identityId) || entry.designation !== "destination") continue;
    if (!nonEmpty(candidate?.source?.externalId) || candidate.source.externalId !== identity.officialEventId) continue;
    if (!linkedOfficialUrl(candidate, identity.officialSourceUrl)) continue;

    let sourceUrl;
    try { sourceUrl = new URL(identity.officialSourceUrl); } catch { continue; }
    if (sourceUrl.protocol !== "https:" || sourceUrl.pathname === "/"
        || !entry.sourceHosts.includes(sourceUrl.hostname.toLowerCase().replace(/^www\./, ""))) continue;
    const listingUrl = new URL(entry.officialSourceUrl);
    if (sourceUrl.pathname === listingUrl.pathname && sourceUrl.search === listingUrl.search) continue;

    const titleMatches = entry.titlePattern?.test(candidate?.sname || "") === true;
    const programMatches = entry.programLabel != null && identity.officialProgramLabel === entry.programLabel;
    if (titleMatches || programMatches) return entry;
  }
  return null;
}
