import "dotenv/config";
import mongoose from "mongoose";
import fs from "node:fs/promises";
import path from "node:path";
import { DATABASE_TARGETS, SCRAPER_DATABASE_NAME } from "../../database-config.mjs";
import { isValidRulesUrl } from "../../models/AssociationV2Schema.mjs";
import { isVerifiedAssociationRulesUrl } from "./association-rules-policy.mjs";

const REVIEW_LOG_DIR = path.resolve(process.cwd(), "scripts-2", "review_log");

function csvCell(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return `"${String(text).replace(/"/g, '""')}"`;
}

export function validateAssociation(record) {
  const reasons = [];
  if (record.description?.startsWith("State branch name is missing")) reasons.push(record.description);
  if (!record.AssocID || typeof record.AssocID !== "string") reasons.push("AssocID is required");
  if (!record.assocName || typeof record.assocName !== "string") reasons.push("assocName is required");
  if (!record.acronym || typeof record.acronym !== "string") reasons.push("acronym is required");
  if (Object.hasOwn(record, "ruleBooks")) reasons.push("ruleBooks is no longer supported; provide rulesUrl instead");
  if (!isValidRulesUrl(record.rulesUrl)) reasons.push("rulesUrl must be a verified HTTPS webpage URL or null; document downloads are not allowed");
  return reasons;
}

export function associationRulesReviewReasons(record) {
  if (record.rulesUrl === null || record.rulesUrl === undefined) return ["No verified official rules landing page configured"];
  if (!isVerifiedAssociationRulesUrl(record.AssocID, record.rulesUrl)) return ["rulesUrl is not in the approved official landing-page catalog"];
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
  const recordsById = new Map(priorRecords.map((entry) => [entry.AssocID, entry]));

  for (const record of records) {
    const candidate = record.normalizedCandidate;
    if (!candidate?.AssocID) continue;
    const prior = recordsById.get(candidate.AssocID);
    const candidateChanged = prior && JSON.stringify(prior.normalizedCandidate) !== JSON.stringify(candidate);
    recordsById.set(candidate.AssocID, {
      AssocID: candidate.AssocID,
      assocName: candidate.assocName,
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

  const storedRecords = [...recordsById.values()].sort((left, right) => left.AssocID.localeCompare(right.AssocID));
  const document = {
    scope: "all Associations",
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

  const columns = ["seedName", "runTimestamp", "databaseTarget", "applyStatus", "AssocID", "assocName", "acronym", "scope", "state", "parentID", "status", "isPlaceholder", "reviewStatus", "reviewNotes", "reviewReasons", "sourceUrl", "sourceExternalId", "lastSeenAt", "normalizedCandidate"];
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

export async function runAssociationSeed({ seedName, records, requiredParentIds = [], apply = process.argv.includes("--apply") }) {
  if (SCRAPER_DATABASE_NAME !== DATABASE_TARGETS.development) {
    throw new Error(`${seedName} is restricted to ${DATABASE_TARGETS.development}; current target is ${SCRAPER_DATABASE_NAME}`);
  }
  const validRecords = [];
  const discardedRecords = [];
  const reviewRecords = [];
  const rulesReviewById = new Map();
  for (const record of records) {
    const reasons = validateAssociation(record);
    if (reasons.length) discardedRecords.push({ status: "discarded", sourceUrl: record.source?.url ?? null, reasons, normalizedCandidate: record });
    else {
      validRecords.push(record);
      const rulesReasons = associationRulesReviewReasons(record);
      if (rulesReasons.length) {
        rulesReviewById.set(record.AssocID, rulesReasons);
        reviewRecords.push({ status: "review", sourceUrl: record.source?.url ?? null, reasons: rulesReasons, normalizedCandidate: record });
      }
    }
  }
  // An unverified non-null URL is held for review and never persisted. A null
  // URL remains schema-valid and can be inserted while the missing page is flagged.
  const insertableRecords = validRecords.filter(record =>
    record.rulesUrl == null || isVerifiedAssociationRulesUrl(record.AssocID, record.rulesUrl)
  );

  let created = 0;
  let existing = 0;
  const statuses = new Map();
  if (apply) {
    if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required for --apply");
    await mongoose.connect(process.env.MONGODB_URI, { dbName: DATABASE_TARGETS.development });
    try {
      const collection = mongoose.connection.db.collection("associations");
      if (requiredParentIds.length) {
        const parents = await collection.find({ AssocID: { $in: requiredParentIds } }, { projection: { AssocID: 1 } }).toArray();
        const found = new Set(parents.map((parent) => parent.AssocID));
        const missing = requiredParentIds.filter((AssocID) => !found.has(AssocID));
        if (missing.length) throw new Error(`Required national Associations are missing: ${missing.join(", ")}. Run the national Association seed first.`);
      }
      for (const record of insertableRecords) {
        const prior = await collection.findOne({ AssocID: record.AssocID });
        if (prior) {
          existing++;
          statuses.set(record.AssocID, "existing");
          continue;
        }
        try {
          await collection.insertOne({ ...record, createdAt: new Date() });
          created++;
          statuses.set(record.AssocID, "created");
        } catch (error) {
          if (error?.code !== 11000) throw error;
          existing++;
          statuses.set(record.AssocID, "existing");
        }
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
      created,
      existing,
    },
    validRecords,
    discardedRecords,
    reviewRecords,
    records: [
      ...validRecords.map((normalizedCandidate) => ({
        status: apply ? (statuses.get(normalizedCandidate.AssocID) ?? "not-written") : "preview",
        sourceUrl: normalizedCandidate.source?.url ?? null,
        sourceExternalId: normalizedCandidate.source?.externalId ?? null,
        reasons: [
          ...(rulesReviewById.get(normalizedCandidate.AssocID) ?? []),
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
