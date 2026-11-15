import "dotenv/config";
import mongoose from "mongoose";
import ShootGroupV2Schema from "../../models/ShootGroupV2Schema.mjs";
import { DATABASE_TARGETS, SCRAPER_DATABASE_NAME } from "../../database-config.mjs";
import { insertOnlyCollection } from "../../insert-only.mjs";

export const ARCHERY_PROGRAM_GROUPS = [
  {
    groupId: "tac",
    groupName: "TAC",
    groupType: "TAC",
    ownerAssociationId: null,
    description: "Total Archery Challenge events.",
    source: { name: "Total Archery Challenge", url: "https://totalarcherychallenge.com/pages/events", externalId: "TAC" },
  },
  {
    groupId: "r100",
    groupName: "R100",
    groupType: "R100",
    ownerAssociationId: null,
    description: "R100 National Archery Tour events.",
    source: { name: "R100 National Archery Tour", url: "https://www.r100.org/", externalId: "R100" },
  },
  {
    groupId: "asa-pro-am",
    groupName: "ASA Pro/Am",
    groupType: "ASA Pro/Am",
    ownerAssociationId: "ASA",
    description: "Archery Shooters Association Pro/Am events.",
    source: { name: "Archery Shooters Association", url: "https://asaarchery.com/pro-am/", externalId: "ASA Pro/Am" },
  },
  {
    groupId: "ibo-triple-crown",
    groupName: "IBO Triple Crown",
    groupType: "IBO Triple Crown",
    ownerAssociationId: "IBO",
    description: "International Bowhunting Organization Triple Crown events.",
    source: { name: "International Bowhunting Organization", url: "https://iboarchery.com/", externalId: "IBO Triple Crown" },
  },
];

export async function seedArcheryProgramGroups({ apply = process.argv.includes("--apply") } = {}) {
  if (SCRAPER_DATABASE_NAME !== DATABASE_TARGETS.development) {
    throw new Error(`Archery program group seed is restricted to ${DATABASE_TARGETS.development}; current target is ${SCRAPER_DATABASE_NAME}`);
  }

  let created = 0;
  let existing = 0;
  if (apply) {
    if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required for --apply");
    const Group = mongoose.models.ShootGroupV2 || mongoose.model("ShootGroupV2", ShootGroupV2Schema);
    await mongoose.connect(process.env.MONGODB_URI, { dbName: DATABASE_TARGETS.development });
    try {
      const associations = mongoose.connection.db.collection("associations");
      const ownerIds = [...new Set(ARCHERY_PROGRAM_GROUPS.map((group) => group.ownerAssociationId).filter(Boolean))];
      const found = new Set((await associations.find({ AssocID: { $in: ownerIds } }, { projection: { AssocID: 1 } }).toArray()).map((item) => item.AssocID));
      const missing = ownerIds.filter((id) => !found.has(id));
      if (missing.length) throw new Error(`Required owner Associations are missing: ${missing.join(", ")}`);

      for (const group of ARCHERY_PROGRAM_GROUPS) {
        const result = await insertOnlyCollection(Group.collection, { groupId: group.groupId }, group, "ShootGroup");
        if (result.inserted) created++;
        else existing++;
      }
    } finally {
      await mongoose.disconnect();
    }
  }

  const report = {
    seedName: "archery-program-groups",
    databaseTarget: DATABASE_TARGETS.development,
    apply,
    counts: { scanned: ARCHERY_PROGRAM_GROUPS.length, created, existing },
    records: ARCHERY_PROGRAM_GROUPS,
  };
  console.log(JSON.stringify(report, null, 2));
  return report;
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  seedArcheryProgramGroups().catch((error) => {
    console.error(`Archery program group seed failed: ${error.message}`);
    process.exitCode = 1;
  });
}
