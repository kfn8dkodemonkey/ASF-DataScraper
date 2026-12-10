import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import { DATABASE_TARGETS, SCRAPER_DATABASE_NAME } from "./database-config.mjs";
import { localDateOnly, shootExpiration } from "./shoot-expiration.mjs";

function exactSnapshotFilter(record) {
  const filter = { shootId: record.shootId, date: record.date };
  if (Object.hasOwn(record, "endDate")) filter.endDate = record.endDate;
  else filter.endDate = { $exists: false };
  return filter;
}

export async function cleanupExpiredShoots(collection, { apply = false, today, now = () => new Date() } = {}) {
  const asOf = today || localDateOnly(now());
  const records = await collection.find({}, { projection: { shootId: 1, date: 1, endDate: 1 } }).toArray();
  const candidates = records.filter(record => shootExpiration(record, asOf).status === "expired");
  let deleted = 0, skipped = records.length - candidates.length, failed = 0;
  if (!apply) return { databaseTarget: DATABASE_TARGETS.development, apply: false, counts: { examined: records.length, expired: candidates.length, deleted, skipped, failed } };

  for (const selected of candidates) {
    if (typeof selected.shootId !== "string" || !selected.shootId.trim()) { skipped++; continue; }
    try {
      const current = await collection.findOne({ shootId: selected.shootId });
      const deletionDay = today || localDateOnly(now());
      if (!current || shootExpiration(current, deletionDay).status !== "expired") { skipped++; continue; }
      const result = await collection.deleteOne(exactSnapshotFilter(current));
      if (result.deletedCount === 1) deleted++;
      else skipped++;
    } catch {
      failed++;
    }
  }
  return { databaseTarget: DATABASE_TARGETS.development, apply: true, counts: { examined: records.length, expired: candidates.length, deleted, skipped, failed } };
}

export async function runExpiredShootCleanup(args = process.argv.slice(2)) {
  const unknown = args.filter(argument => argument !== "--apply");
  if (unknown.length) throw new Error("Usage: npm run cleanup:expired-shoots [--apply]");
  const apply = args.includes("--apply");
  if (SCRAPER_DATABASE_NAME !== DATABASE_TARGETS.development) throw new Error(`Expired Shoot cleanup is restricted to ${DATABASE_TARGETS.development}; configured target is ${SCRAPER_DATABASE_NAME}`);
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required to inspect expired Shoot records");
  await mongoose.connect(process.env.MONGODB_URI, { dbName: DATABASE_TARGETS.development });
  try {
    const result = await cleanupExpiredShoots(mongoose.connection.db.collection("shoots"), { apply });
    console.log(JSON.stringify(result, null, 2));
    return result;
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runExpiredShootCleanup().catch(error => { console.error(error.message); process.exitCode = 1; });
