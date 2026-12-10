export function localDateOnly(now = new Date()) {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function isValidDateOnly(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Compare canonical date-only values lexically; never parse through local time. */
export function shootExpiration(record, today = localDateOnly()) {
  if (!isValidDateOnly(today)) throw new TypeError("today must be a valid ISO date-only value");
  const expiryDate = record?.endDate != null ? record.endDate : record?.date;
  if (!isValidDateOnly(expiryDate)) {
    return { status: "indeterminate", expiryDate: expiryDate ?? null, reason: "Missing or invalid expiration date" };
  }
  return expiryDate < today
    ? { status: "expired", expiryDate, reason: "Shoot final calendar date has passed" }
    : { status: "active", expiryDate, reason: null };
}

export function partitionShootCandidates(records, { today = localDateOnly() } = {}) {
  const active = [], expired = [], indeterminate = [];
  for (const record of records || []) {
    const candidate = record?.normalizedCandidate || record;
    const expiration = shootExpiration(candidate, today);
    if (expiration.status === "expired") expired.push({ ...record, status: "discarded", reasons: [...new Set([...(record?.reasons || []), expiration.reason])] });
    else if (expiration.status === "indeterminate") indeterminate.push({ ...record, status: "needs_review", reasons: [...new Set([...(record?.reasons || []), expiration.reason])] });
    else active.push(record);
  }
  return { active, expired, indeterminate };
}
