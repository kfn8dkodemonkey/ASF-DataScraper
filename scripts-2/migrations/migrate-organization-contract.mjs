import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import mongoose from "mongoose";
import OrganizationV2Schema from "../models/OrganizationV2Schema.mjs";
import ShootV2Schema from "../models/ShootV2Schema.mjs";
import ShootGroupV2Schema from "../models/ShootGroupV2Schema.mjs";
import VenueV2Schema from "../models/VenueV2Schema.mjs";
import { DATABASE_TARGETS } from "../database-config.mjs";
import { buildOrganizationContractPlan, buildOrganizationContractRollbackPlan } from "./organization-contract.mjs";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const rollbackIndex = args.indexOf("--rollback");
const rollbackPath = rollbackIndex >= 0 ? args[rollbackIndex + 1] : null;
const unknown = args.filter((arg, index) => arg !== "--apply" && arg !== "--rollback" && !(rollbackIndex >= 0 && index === rollbackIndex + 1));
if (unknown.length || (rollbackIndex >= 0 && !rollbackPath)) throw new Error("Usage: node scripts-2/migrations/migrate-organization-contract.mjs [--apply] [--rollback <backup.json>]");
if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required for the read-only development preflight");

const model = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);
const validate = async (Schema, records, label) => {
  const Model = model(`MigrationValidation${label}`, Schema);
  for (const record of records) {
    const doc = new Model(record);
    await doc.validate();
  }
};
const changed = (before, after) => Object.keys(after).filter(key => key !== "_id" && JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null));
const getPath = (record, field) => field.split(".").reduce((value, part) => value?.[part], record);
const hasPath = (record, field) => getPath(record, field) !== undefined;
const exactFilter = (before, fields) => Object.fromEntries(["_id", ...fields].map(key => [key, key.includes(".") ? (hasPath(before, key) ? getPath(before, key) : { $exists: false }) : (Object.hasOwn(before, key) ? before[key] : { $exists: false })]));
const backupRoot = path.resolve("scripts-2/migrations/backups");
const ejson = mongoose.mongo.BSON.EJSON;
const writeBackup = async (file, document) => fs.writeFile(file, `${ejson.stringify(document, null, 2, { relaxed: false })}\n`, { flag: "wx" });
const uniqueIndexes = [
  { collection: "venues", key: { venueId: 1 }, name: "venueId_1" },
  { collection: "organizations", key: { orgId: 1 }, name: "orgId_1" },
  { collection: "shoots", key: { shootId: 1 }, name: "shootId_1" },
  { collection: "shootGroups", key: { groupId: 1 }, name: "groupId_1" },
];

await mongoose.connect(process.env.MONGODB_URI, { dbName: DATABASE_TARGETS.development });
try {
  const db = mongoose.connection.db;
  if (db.databaseName !== "ASFinder-Dev") throw new Error(`Migration target mismatch: expected ASFinder-Dev, got ${db.databaseName}`);
  const [associations, organizations, venues, shoots, shootGroups] = await Promise.all([
    db.collection("associations").find({}).toArray(),
    db.collection("organizations").find({}).toArray(),
    db.collection("venues").find({}).toArray(),
    db.collection("shoots").find({}).toArray(),
    db.collection("shootGroups").find({}).toArray(),
  ]);
  if (rollbackPath) {
    const backup = ejson.parse(await fs.readFile(path.resolve(rollbackPath), "utf8"));
    if (backup.database !== "ASFinder-Dev") throw new Error("Rollback backup is not scoped to ASFinder-Dev");
    const plan = buildOrganizationContractRollbackPlan({ backup, organizations, shoots, shootGroups });
    if (plan.conflicts.length) {
      console.error(JSON.stringify({ status: "rollback-blocked", target: "ASFinder-Dev", summary: plan.summary, conflicts: plan.conflicts }, null, 2));
      process.exitCode = 2;
    } else {
      console.log(JSON.stringify({ status: apply ? "rollback-preflight-passed" : "rollback-preview", target: "ASFinder-Dev", summary: plan.summary, conflicts: [] }, null, 2));
      if (apply) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        await fs.mkdir(backupRoot, { recursive: true });
        const beforeRollbackPath = path.join(backupRoot, `organization-contract-before-rollback-${stamp}.json`);
        await writeBackup(beforeRollbackPath, { database: "ASFinder-Dev", createdAt: new Date(), organizations: plan.organizationDeletes, groupUpdates: plan.groupUpdates, shootUpdates: plan.shootUpdates });
        const session = await mongoose.startSession();
        try {
          await session.withTransaction(async () => {
            for (const item of [...plan.groupUpdates, ...plan.shootUpdates]) {
              const collectionName = plan.groupUpdates.includes(item) ? "shootGroups" : "shoots";
              const set = Object.fromEntries(item.fields.filter(field => hasPath(item.after, field)).map(field => [field, getPath(item.after, field)]));
              const unset = Object.fromEntries(item.fields.filter(field => !hasPath(item.after, field)).map(field => [field, ""]));
              const result = await db.collection(collectionName).updateOne(
                exactFilter(item.before, item.fields),
                { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) },
                { session },
              );
              if (result.matchedCount !== 1) throw new Error(`${collectionName} ${item.before.groupId ?? item.before.shootId} changed after rollback preflight`);
            }
            for (const record of plan.organizationDeletes) {
              const result = await db.collection("organizations").deleteOne(record, { session });
              if (result.deletedCount !== 1) throw new Error(`Organization ${record.orgId} changed after rollback preflight`);
            }
          });
        } finally { await session.endSession(); }
        const [postOrganizations, postShoots, postGroups] = await Promise.all([
          db.collection("organizations").find({}).toArray(), db.collection("shoots").find({}).toArray(), db.collection("shootGroups").find({}).toArray(),
        ]);
        const verification = buildOrganizationContractRollbackPlan({ backup, organizations: postOrganizations, shoots: postShoots, shootGroups: postGroups });
        if (verification.conflicts.length || verification.organizationDeletes.length || verification.groupUpdates.length || verification.shootUpdates.length) throw new Error("Post-rollback verification failed");
        console.log(JSON.stringify({ status: "rollback-applied-and-verified", database: "ASFinder-Dev", beforeRollbackBackup: beforeRollbackPath, organizationsRemoved: plan.organizationDeletes.length, shootGroupsRestored: plan.groupUpdates.length, shootsRestored: plan.shootUpdates.length }, null, 2));
      }
    }
    process.exitCode = process.exitCode || 0;
  } else {
  const plan = buildOrganizationContractPlan({ associations, organizations, venues, shoots, shootGroups });
  if (plan.conflicts.length) {
    console.error(JSON.stringify({ status: "blocked", target: "ASFinder-Dev", summary: plan.summary, conflicts: plan.conflicts }, null, 2));
    process.exitCode = 2;
  } else {
    const mappedOrganizations = [...organizations, ...plan.organizationInserts];
    const mappedShootGroups = shootGroups.map(record => plan.groupUpdates.find(item => item.before._id?.equals?.(record._id) || item.before.groupId === record.groupId)?.after ?? record);
    const mappedShoots = shoots.map(record => plan.shootUpdates.find(item => item.before._id?.equals?.(record._id) || item.before.shootId === record.shootId)?.after ?? record);
    await validate(OrganizationV2Schema, mappedOrganizations, "Organization");
    await validate(ShootGroupV2Schema, mappedShootGroups, "ShootGroup");
    await validate(ShootV2Schema, mappedShoots, "Shoot");
    await validate(VenueV2Schema, venues, "Venue");
    const indexStatus = await Promise.all(uniqueIndexes.map(async required => {
      const indexes = await db.collection(required.collection).indexes();
      const actual = indexes.find(index => index.unique && JSON.stringify(index.key) === JSON.stringify(required.key));
      return { ...required, exists: Boolean(actual), actualName: actual?.name ?? null };
    }));
    const report = { status: apply ? "preflight-passed-ready-to-apply" : "preview", target: "ASFinder-Dev", summary: plan.summary, requiredUniqueIndexes: indexStatus, conflicts: [] };
    console.log(JSON.stringify(report, null, 2));
    if (apply) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      await fs.mkdir(backupRoot, { recursive: true });
      const backupPath = path.join(backupRoot, `organization-contract-${stamp}.json`);
      await writeBackup(backupPath, { database: "ASFinder-Dev", createdAt: new Date(), insertedOrganizations: plan.organizationInserts, groupUpdates: plan.groupUpdates, shootUpdates: plan.shootUpdates });
      for (const required of uniqueIndexes) {
        const indexes = await db.collection(required.collection).indexes();
        if (!indexes.some(index => index.unique && JSON.stringify(index.key) === JSON.stringify(required.key))) {
          await db.collection(required.collection).createIndex(required.key, { unique: true, name: required.name });
        }
      }
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          for (const record of plan.organizationInserts) await db.collection("organizations").insertOne(record, { session });
          for (const item of plan.groupUpdates) {
            const fields = changed(item.before, item.after);
            const set = Object.fromEntries(fields.filter(key => Object.hasOwn(item.after, key)).map(key => [key, item.after[key]]));
            const unset = Object.fromEntries(fields.filter(key => !Object.hasOwn(item.after, key)).map(key => [key, ""]));
            const result = await db.collection("shootGroups").updateOne(exactFilter(item.before, fields), { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) }, { session });
            if (result.matchedCount !== 1) throw new Error(`ShootGroup ${item.before.groupId} changed after preflight; aborting transaction`);
          }
          for (const item of plan.shootUpdates) {
            const fields = changed(item.before, item.after);
            const set = Object.fromEntries(fields.filter(key => Object.hasOwn(item.after, key)).map(key => [key, item.after[key]]));
            const unset = Object.fromEntries(fields.filter(key => !Object.hasOwn(item.after, key)).map(key => [key, ""]));
            const result = await db.collection("shoots").updateOne(exactFilter(item.before, fields), { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) }, { session });
            if (result.matchedCount !== 1) throw new Error(`Shoot ${item.before.shootId} changed after preflight; aborting transaction`);
          }
        });
      } finally { await session.endSession(); }
      const [postAssociations, postOrganizations, postVenues, postShoots, postGroups] = await Promise.all([
        db.collection("associations").find({}).toArray(), db.collection("organizations").find({}).toArray(), db.collection("venues").find({}).toArray(), db.collection("shoots").find({}).toArray(), db.collection("shootGroups").find({}).toArray(),
      ]);
      const verification = buildOrganizationContractPlan({ associations: postAssociations, organizations: postOrganizations, venues: postVenues, shoots: postShoots, shootGroups: postGroups });
      if (verification.conflicts.length || verification.organizationInserts.length || verification.shootUpdates.length || verification.groupUpdates.length) throw new Error(`Post-migration verification failed: ${JSON.stringify(verification.conflicts)}`);
      for (const required of uniqueIndexes) {
        const indexes = await db.collection(required.collection).indexes();
        if (!indexes.some(index => index.unique && JSON.stringify(index.key) === JSON.stringify(required.key))) throw new Error(`Required unique index is missing after migration: ${required.collection}.${Object.keys(required.key)[0]}`);
      }
      console.log(JSON.stringify({ status: "applied-and-verified", database: "ASFinder-Dev", backupPath, organizationsInserted: plan.organizationInserts.length, shootGroupsUpdated: plan.groupUpdates.length, shootsUpdated: plan.shootUpdates.length, postMigrationConflicts: verification.conflicts.length }, null, 2));
    }
  }
  }
} finally {
  await mongoose.disconnect();
}
