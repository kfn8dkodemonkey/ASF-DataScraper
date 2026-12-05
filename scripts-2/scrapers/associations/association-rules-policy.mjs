/** Official Association rules landing pages verified for the current V2 catalog. */
export const ASSOCIATION_RULES_URLS = Object.freeze({
  NFAA: "https://nfaausa.com/about/constitution",
  USA_ARCHERY: "https://www.usarchery.org/events/rules",
  ASA: "https://asaarchery.com/rules/",
  IBO: "https://iboarchery.com/rules-and-regulations",
  NASP: "https://nasptournaments.org/rules/default.aspx",
});

export function isVerifiedAssociationRulesUrl(AssocID, rulesUrl) {
  if (rulesUrl === null || rulesUrl === undefined) return false;
  const approvedUrl = ASSOCIATION_RULES_URLS[AssocID];
  if (!approvedUrl) return false;
  try {
    const candidate = new URL(rulesUrl);
    const approved = new URL(approvedUrl);
    candidate.hash = "";
    approved.hash = "";
    candidate.hostname = candidate.hostname.toLowerCase();
    approved.hostname = approved.hostname.toLowerCase();
    candidate.pathname = candidate.pathname.replace(/\/$/, "") || "/";
    approved.pathname = approved.pathname.replace(/\/$/, "") || "/";
    return candidate.toString() === approved.toString();
  } catch {
    return false;
  }
}
