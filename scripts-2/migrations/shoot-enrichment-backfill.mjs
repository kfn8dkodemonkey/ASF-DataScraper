import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import { EJSON } from "bson";
import ShootV2Schema from "../models/ShootV2Schema.mjs";
import { DATABASE_TARGETS } from "../database-config.mjs";

export const ENRICHMENT_FIELDS = Object.freeze([
  "description",
  "shootType",
  "shootFormat",
  "registrationUrl",
]);

export const EXCLUDED_SOURCE_IDS = new Set(["38563", "38604", "38622"]);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_PREVIEW = path.join(
  ROOT,
  "scripts-2/review_log/nfaa-events-review-2026-12-01T05-39-09-755Z.json"
);
const DEFAULT_SNAPSHOT = path.join(
  ROOT,
  "scripts-2/review_log/release-snapshot-2026-11-20.ejson.json"
);
const BACKUP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "backups");

export function isMissingEnrichment(value) {
  return value == null ||
    (typeof value === "string" && value.trim() === "") ||
    (Array.isArray(value) && value.length === 0);
}

function comparable(value) {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) {
    return value.map(item => typeof item === "string" ? item.trim() : item)
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  return value;
}

export function equivalentEnrichment(left, right) {
  return JSON.stringify(comparable(left)) === JSON.stringify(comparable(right));
}

export function matchIdentity(record, candidate) {
  return record?.shootId === candidate?.shootId &&
    record?.source?.externalId != null &&
    String(record.source.externalId) === String(candidate?.source?.externalId) &&
    record?.sname === candidate?.sname &&
    record?.date === candidate?.date &&
    (record?.endDate ?? null) === (candidate?.endDate ?? null);
}

export function planEnrichment(record, candidate) {
  const set = {};
  const conflicts = [];
  for (const field of ENRICHMENT_FIELDS) {
    const incoming = candidate?.[field];
    if (isMissingEnrichment(incoming)) continue;
    const current = record?.[field];
    if (isMissingEnrichment(current)) {
      set[field] = incoming;
    } else if (!equivalentEnrichment(current, incoming)) {
      conflicts.push(field);
    }
  }
  return { set, conflicts };
}

function parseArgs(args) {
  const options = { mode: null, preview: DEFAULT_PREVIEW, snapshot: DEFAULT_SNAPSHOT };
  for (const arg of args) {
    if (arg === "--apply") options.mode = "apply";
    else if (arg === "--dry-run") options.mode = "dry-run";
    else if (arg.startsWith("--preview=")) options.preview = path.resolve(arg.slice(10));
    else if (arg.startsWith("--snapshot=")) options.snapshot = path.resolve(arg.slice(11));
    else throw new Error(`Unsupported argument: ${arg}`);
  }
  if (!options.mode) throw new Error("Specify exactly one mode: --dry-run or --apply");
  return options;
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, "utf8"));
}

function getSnapshotShoots(snapshot) {
  const shoots = snapshot?.collections?.shoots;
  if (!Array.isArray(shoots)) throw new Error("Release snapshot has no collections.shoots array");
  return shoots;
}

export function selectEligibleCandidates(preview, snapshot) {
  const baseline = getSnapshotShoots(snapshot);
  const baselineBySourceId = new Map();
  for (const record of baseline) {
    const id = record?.source?.externalId;
    if (id == null) continue;
    const key = String(id);
    if (baselineBySourceId.has(key)) throw new Error(`Duplicate baseline source ID ${key}`);
    baselineBySourceId.set(key, record);
  }

  const previewById = new Map();
  for (const candidate of preview?.validRecords || []) {
    const id = candidate?.source?.externalId;
    if (id == null) continue;
    const key = String(id);
    if (previewById.has(key)) throw new Error(`Duplicate preview candidate for source ID ${key}`);
    previewById.set(key, candidate);
  }

  const candidates = [];
  for (const [sourceId, baselineRecord] of baselineBySourceId) {
    if (EXCLUDED_SOURCE_IDS.has(sourceId)) continue;
    const candidate = previewById.get(sourceId);
    if (!candidate) continue;
    if (baselineRecord.shootId !== candidate.shootId ||
        baselineRecord.sname !== candidate.sname ||
        baselineRecord.date !== candidate.date ||
        (baselineRecord.endDate ?? null) !== (candidate.endDate ?? null)) {
      throw new Error(`Preview identity differs from accepted baseline for source ID ${sourceId}`);
    }
    if (candidate.source?.name !== "NFAA Find an Event Calendar") {
      throw new Error(`Unexpected source metadata for NFAA event ${sourceId}`);
    }
    candidates.push(candidate);
  }
  if (candidates.length !== 55) {
    throw new Error(`Expected 55 eligible candidates after exclusions; found ${candidates.length}`);
  }
  return candidates;
}

function rawFieldGuard(record, field) {
  if (Object.hasOwn(record, field)) return { [field]: record[field] };
  return { [field]: { $exists: false } };
}

function stableJson(value) {
  if (Array.isArray(value)) return value.map(stableJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableJson(value[key])]));
  }
  return value;
}

function makeModel() {
  return mongoose.models.ShootEnrichmentBackfillValidation ||
    mongoose.model("ShootEnrichmentBackfillValidation", ShootV2Schema);
}

async function validateShoot(record) {
  const value = { ...record };
  delete value._id;
  delete value.createdAt;
  delete value.updatedAt;
  delete value.__v;
  await new (makeModel())(value).validate();
}

async function execute() {
  const options = parseArgs(process.argv.slice(2));
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required");
  const [preview, snapshot] = await Promise.all([
    readJson(options.preview),
    readJson(options.snapshot),
  ]);
  if (preview.databaseTarget !== DATABASE_TARGETS.development) {
    throw new Error(`Preview target must be ${DATABASE_TARGETS.development}`);
  }

  const candidates = selectEligibleCandidates(preview, snapshot);
  await mongoose.connect(process.env.MONGODB_URI, { dbName: DATABASE_TARGETS.development });
  try {
    const db = mongoose.connection.db;
    if (db?.databaseName !== DATABASE_TARGETS.development) {
      throw new Error(`Connected database mismatch: expected ${DATABASE_TARGETS.development}`);
    }
    const collection = db.collection("shoots");
    const records = [];
    for (const candidate of candidates) {
      const matches = await collection.find({
        $or: [
          { shootId: candidate.shootId },
          { "source.externalId": String(candidate.source.externalId) },
        ],
      }).toArray();
      if (matches.length !== 1 || !matchIdentity(matches[0], candidate)) {
        records.push({ sourceId: String(candidate.source.externalId), candidate, status: "unmatched-or-ambiguous", found: matches.length });
        continue;
      }
      const current = matches[0];
      const plan = planEnrichment(current, candidate);
      if (plan.conflicts.length) {
        records.push({ sourceId: String(candidate.source.externalId), candidate, current, status: "conflict", conflicts: plan.conflicts });
        continue;
      }
      if (!Object.keys(plan.set).length) {
        records.push({ sourceId: String(candidate.source.externalId), candidate, current, status: "no-missing-values", set: {} });
        continue;
      }
      const merged = { ...current, ...plan.set };
      await validateShoot(merged);
      records.push({ sourceId: String(candidate.source.externalId), candidate, current, status: "ready", set: plan.set });
    }

    const ready = records.filter(record => record.status === "ready");
    const fieldCounts = Object.fromEntries(ENRICHMENT_FIELDS.map(field => [
      field,
      ready.filter(record => Object.hasOwn(record.set, field)).length,
    ]));
    const summary = {
      database: db.databaseName,
      mode: options.mode,
      candidates: candidates.length,
      matchedReady: ready.length,
      unmatchedOrAmbiguous: records.filter(record => record.status === "unmatched-or-ambiguous").length,
      conflicting: records.filter(record => record.status === "conflict").length,
      alreadyComplete: records.filter(record => record.status === "no-missing-values").length,
      fieldUpdateCounts: fieldCounts,
      excludedSourceIds: [...EXCLUDED_SOURCE_IDS],
      entryFeeChanges: 0,
    };

    if (options.mode === "dry-run") {
      console.log(JSON.stringify({ ...summary, conflicts: records.filter(r => r.status === "conflict").map(r => ({ sourceId: r.sourceId, fields: r.conflicts })), unmatched: records.filter(r => r.status === "unmatched-or-ambiguous").map(r => ({ sourceId: r.sourceId, found: r.found })) }, null, 2));
      return;
    }

    if (!ready.length) throw new Error("Apply requested, but no eligible updates were found");
    const stamp = new Date().toISOString().replaceAll(":", "-");
    const backupPath = path.join(BACKUP_DIR, `nfaa-shoot-enrichment-before-${stamp}.ejson.json`);
    const backup = {
      database: db.databaseName,
      collection: "shoots",
      createdAt: new Date().toISOString(),
      purpose: "Recoverable preimage for the scoped NFAA enrichment backfill",
      records: ready.map(record => record.current),
    };
    await fs.mkdir(BACKUP_DIR, { recursive: true });
    await fs.writeFile(backupPath, EJSON.stringify(backup, null, 2, { relaxed: false }), { flag: "wx", mode: 0o600 });

    const updated = [];
    for (const record of ready) {
      const guards = [
        { shootId: record.current.shootId },
        { "source.externalId": String(record.current.source.externalId) },
        { sname: record.current.sname },
        { date: record.current.date },
        { endDate: record.current.endDate ?? null },
        ...ENRICHMENT_FIELDS.map(field => rawFieldGuard(record.current, field)),
      ];
      const result = await collection.updateOne({ $and: guards }, { $set: record.set });
      if (result.matchedCount !== 1 || result.modifiedCount !== 1) {
        throw new Error(`Optimistic update failed for NFAA source ID ${record.sourceId}; matched=${result.matchedCount}, modified=${result.modifiedCount}. Backup: ${backupPath}`);
      }
      updated.push(record);
    }

    for (const record of updated) {
      const after = await collection.findOne({ shootId: record.current.shootId });
      if (!after) throw new Error(`Updated Shoot disappeared: ${record.current.shootId}; backup: ${backupPath}`);
      await validateShoot(after);
      const expected = { ...record.current, ...record.set };
      if (JSON.stringify(stableJson(EJSON.serialize(after))) !== JSON.stringify(stableJson(EJSON.serialize(expected)))) {
        throw new Error(`Post-update verification found an unexpected field change for source ID ${record.sourceId}; backup: ${backupPath}`);
      }
    }

    console.log(JSON.stringify({ ...summary, updatedRecords: updated.length, backupPath }, null, 2));
  } finally {
    await mongoose.disconnect();
  }
}

const isDirectExecution = process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  execute().catch(error => {
    console.error(`Shoot enrichment backfill failed: ${error.message}`);
    process.exitCode = 1;
  });
}
