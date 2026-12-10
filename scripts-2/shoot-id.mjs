/**
 * Deterministic Shoot IDs. Venue organizer IDs retain the legacy formula.
 * Organization IDs retain the legacy association namespace so migrated
 * Association-organized Shoot IDs remain stable.
 */
export function structuralId(...parts) {
  return parts.map(value => String(value ?? "").normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "").trim().toLowerCase()
    .replace(/[^a-z0-9]/g, "")).join("");
}

export function shootIdBase(candidate = {}) {
  const hasVenue = typeof candidate.venueId === "string" && Boolean(candidate.venueId.trim());
  const hasOrganization = typeof candidate.orgId === "string" && Boolean(candidate.orgId.trim());
  if (hasVenue === hasOrganization || !candidate.sname?.trim() || !candidate.date?.trim()) return null;
  if (hasVenue) return structuralId(candidate.sname, candidate.date, candidate.venueId);
  return `${structuralId(candidate.sname, candidate.date)}::association::${structuralId(candidate.orgId)}`;
}

export function isValidShootId(value, candidate = {}) {
  const base = shootIdBase(candidate);
  if (!base || typeof value !== "string") return false;
  if (value === base) return true;
  if (!value.startsWith(base)) return false;
  return /^[1-9]\d*$/.test(value.slice(base.length));
}
