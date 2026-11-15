/**
 * Deterministic Shoot IDs. Venue organizer IDs retain the legacy formula.
 * Association IDs use a punctuation-delimited namespace that cannot occur in
 * structurally cleaned Venue IDs.
 */
export function structuralId(...parts) {
  return parts.map(value => String(value ?? "").normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "").trim().toLowerCase()
    .replace(/[^a-z0-9]/g, "")).join("");
}

export function shootIdBase(candidate = {}) {
  const hasVenue = typeof candidate.venueId === "string" && Boolean(candidate.venueId.trim());
  const hasAssociation = typeof candidate.associationId === "string" && Boolean(candidate.associationId.trim());
  if (hasVenue === hasAssociation || !candidate.sname?.trim() || !candidate.date?.trim()) return null;
  if (hasVenue) return structuralId(candidate.sname, candidate.date, candidate.venueId);
  return `${structuralId(candidate.sname, candidate.date)}::association::${structuralId(candidate.associationId)}`;
}

export function isValidShootId(value, candidate = {}) {
  const base = shootIdBase(candidate);
  if (!base || typeof value !== "string") return false;
  if (value === base) return true;
  if (!value.startsWith(base)) return false;
  return /^[1-9]\d*$/.test(value.slice(base.length));
}
