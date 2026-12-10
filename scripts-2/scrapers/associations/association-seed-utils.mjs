import "dotenv/config";
import mongoose from "mongoose";
import fs from "node:fs/promises";
import path from "node:path";
import { DATABASE_TARGETS, SCRAPER_DATABASE_NAME } from "../../database-config.mjs";
import { isValidRulesUrl } from "../../models/rules-url.mjs";
import { isVerifiedAssociationRulesUrl } from "./association-rules-policy.mjs";
import { validateV2Candidate } from "../../candidate-validator.mjs";
import { insertOnlyCollection } from "../../insert-only.mjs";

const REVIEW_LOG_DIR = path.resolve(process.cwd(), "scripts-2", "review_log");

function csvCell(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return `"${String(text).replace(/"/g, '""')}"`;
}

export function validateOrganization(record) {
  const reasons = validateV2Candidate(record, "Organization");
  if (record?.description?.startsWith("State branch name is missing")) reasons.push(record.description);
  if (Object.hasOwn(record || {}, "ruleBooks")) reasons.push("ruleBooks is no longer supported; provide rulesUrl instead");
  if (record?.organizationType === "Association" && !isValidRulesUrl(record.rulesUrl)) reasons.push("rulesUrl must be a verified HTTPS webpage URL or null; document downloads are not allowed");
  return reasons;
}

export const validateAssociation = validateOrganization;

export function associationRulesReviewReasons(record) {
  if (record.organizationType !== "Association") return [];
  if (record.rulesUrl === null || record.rulesUrl === undefined) return ["No verified official rules landing page configured"];
  if (!isVerifiedAssociationRulesUrl(record.orgId, record.rulesUrl)) return ["rulesUrl is not in the approved official landing-page catalog"];
  return [];
}

async function writeReviewFiles({ records, seedName, runTimestamp, apply }) {
  const jsonPath = path.join(REVIEW_LOG_DIR, "Need_Review.json");
  const csvPath = path.join(REVIEW_LOG_DIR, "Need_Review.csv");
  await fs.mkdir(REVIEW_LOG_DIR, { recursive: true });

  let priorDocument = null;
  try {
    priorDocument = JSON.parse(await fs.readFile(jsonPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const priorRecords = Array.isArray(priorDocument?.records) ? priorDocument.records : [];
  const recordsById = new Map(priorRecords.map((entry) => {
    const orgId = entry.orgId ?? entry.AssocID;
    const normalized = { ...entry, orgId, orgName: entry.orgName ?? entry.assocName };
    delete normalized.AssocID;
    delete normalized.assocName;
    return [orgId, normalized];
  }).filter(([orgId]) => orgId));

  for (const record of records) {
    const candidate = record.normalizedCandidate;
    if (!candidate?.orgId) continue;
    const prior = recordsById.get(candidate.orgId);
    const candidateChanged = prior && JSON.stringify(prior.normalizedCandidate) !== JSON.stringify(candidate);
    recordsById.set(candidate.orgId, {
      orgId: candidate.orgId,
      orgName: candidate.orgName,
      organizationType: candidate.organizationType,
      acronym: candidate.acronym,
      scope: candidate.scope,
      state: candidate.state ?? null,
      parentID: candidate.parentID ?? null,
      status: record.status,
      isPlaceholder: Boolean(candidate.description?.includes("Placeholder")),
      reviewStatus: candidateChanged ? "pending" : prior?.reviewStatus ?? "pending",
      reviewNotes: prior?.reviewNotes ?? "",
      reviewReasons: record.reasons ?? [],
      sourceUrl: record.sourceUrl ?? candidate.source?.url ?? null,
      sourceExternalId: record.sourceExternalId ?? candidate.source?.externalId ?? null,
      lastSeenAt: runTimestamp,
      normalizedCandidate: candidate,
    });
  }

  const storedRecords = [...recordsById.values()].sort((left, right) => left.orgId.localeCompare(right.orgId));
  const document = {
    scope: "all Organizations",
    seedName,
    runTimestamp,
    databaseTarget: DATABASE_TARGETS.development,
    apply,
    counts: {
      records: storedRecords.length,
      pendingReview: storedRecords.filter((record) => record.reviewStatus === "pending").length,
      placeholders: storedRecords.filter((record) => record.isPlaceholder).length,
    },
    records: storedRecords,
  };
  await fs.writeFile(jsonPath, `${JSON.stringify(document, null, 2)}\n`);

  const columns = ["seedName", "runTimestamp", "databaseTarget", "applyStatus", "orgId", "orgName", "organizationType", "acronym", "scope", "state", "parentID", "status", "isPlaceholder", "reviewStatus", "reviewNotes", "reviewReasons", "sourceUrl", "sourceExternalId", "lastSeenAt", "normalizedCandidate"];
  const lines = [
    columns.map(csvCell).join(","),
    ...storedRecords.map((record) => columns.map((key) => csvCell({
      seedName,
      runTimestamp,
      databaseTarget: DATABASE_TARGETS.development,
      applyStatus: apply ? "apply" : "read-only",
      ...record,
    }[key])).join(",")),
  ];
  await fs.writeFile(csvPath, `${lines.join("\r\n")}\r\n`);
  return { jsonPath, csvPath, records: storedRecords.length };
}

export async function runOrganizationSeed({ seedName, records, requiredParentIds = [], apply = process.argv.includes("--apply") }) {
  if (SCRAPER_DATABASE_NAME !== DATABASE_TARGETS.development) {
    throw new Error(`${seedName} is restricted to ${DATABASE_TARGETS.development}; current target is ${SCRAPER_DATABASE_NAME}`);
  }
  const validRecords = [];
  const discardedRecords = [];
  const reviewRecords = [];
  const rulesReviewById = new Map();
  for (const record of records) {
    const normalized = { ...record, isClaimed: record.isClaimed ?? false, accOwner: record.accOwner ?? "" };
    const reasons = validateOrganization(normalized);
    if (reasons.length) discardedRecords.push({ status: "discarded", sourceUrl: normalized.source?.url ?? null, reasons, normalizedCandidate: normalized });
    else {
      validRecords.push(normalized);
      const rulesReasons = associationRulesReviewReasons(normalized);
      if (rulesReasons.length) {
        rulesReviewById.set(normalized.orgId, rulesReasons);
        reviewRecords.push({ status: "review", sourceUrl: normalized.source?.url ?? null, reasons: rulesReasons, normalizedCandidate: normalized });
      }
    }
  }
  // An unverified non-null URL is held for review and never persisted. A null
  // URL remains schema-valid and can be inserted while the missing page is flagged.
  const insertableRecords = validRecords.filter(record =>
    record.organizationType !== "Association" || record.rulesUrl == null || isVerifiedAssociationRulesUrl(record.orgId, record.rulesUrl)
  );

  const counts = { created: 0, updated: 0, skipped: 0, failed: 0 };
  const statuses = new Map();
  if (apply) {
    if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required for --apply");
    await mongoose.connect(process.env.MONGODB_URI, { dbName: DATABASE_TARGETS.development });
    try {
      const collection = mongoose.connection.db.collection("organizations");
      if (requiredParentIds.length) {
        const parents = await collection.find({ orgId: { $in: requiredParentIds }, organizationType: "Association" }, { projection: { orgId: 1 } }).toArray();
        const found = new Set(parents.map((parent) => parent.orgId));
        const missing = requiredParentIds.filter((orgId) => !found.has(orgId));
        if (missing.length) throw new Error(`Required parent Association Organizations are missing: ${missing.join(", ")}. Seed Organizations first.`);
      }
      for (const record of insertableRecords) {
        const result = await insertOnlyCollection(collection, { orgId: record.orgId }, { ...record, createdAt: new Date() }, "Organization");
        const status = result.status || (result.inserted ? "created" : result.updated ? "updated" : result.failed ? "failed" : "skipped");
        statuses.set(record.orgId, status);
        if (status === "inserted") counts.created++;
        else if (status === "updated") counts.updated++;
        else if (status === "failed") counts.failed++;
        else counts.skipped++;
      }
    } finally {
      await mongoose.disconnect();
    }
  }

  const runTimestamp = new Date().toISOString();
  const report = {
    seedName,
    sourceUrl: null,
    runTimestamp,
    databaseTarget: DATABASE_TARGETS.development,
    apply,
    counts: {
      scanned: records.length,
      valid: validRecords.length,
      discarded: discardedRecords.length,
      needsReview: reviewRecords.length,
      ...counts,
    },
    validRecords,
    discardedRecords,
    reviewRecords,
    records: [
      ...validRecords.map((normalizedCandidate) => ({
        status: apply ? (statuses.get(normalizedCandidate.orgId) ?? "not-written") : "preview",
        sourceUrl: normalizedCandidate.source?.url ?? null,
        sourceExternalId: normalizedCandidate.source?.externalId ?? null,
        reasons: [
          ...(rulesReviewById.get(normalizedCandidate.orgId) ?? []),
          ...(!apply ? ["Read-only run; not written"] : []),
        ],
        normalizedCandidate,
      })),
      ...discardedRecords,
    ],
  };
  const reports = await writeReviewFiles({ records: report.records, seedName, runTimestamp: report.runTimestamp, apply });
  console.log(JSON.stringify({ ...report.counts, target: DATABASE_TARGETS.development, apply, reports }, null, 2));
  return { report, reports };
}

export const runAssociationSeed = runOrganizationSeed;
