import test from "node:test";
import assert from "node:assert/strict";
import { buildOrganizationContractPlan, buildOrganizationContractRollbackPlan } from "./organization-contract.mjs";
import { shootIdBase } from "../shoot-id.mjs";

const base = () => ({
  associations: [
    { _id: "a1", AssocID: "NFAA", assocName: "National Field Archery Association", acronym: "NFAA", rulesUrl: "https://nfaa.example/rules", contact: { email: "info@nfaa.example" }, isClaimed: true, accOwner: "Owner", createdAt: "created" },
  ],
  organizations: [],
  venues: [{ venueId: "clubdenverco", sanctioningAssociationIds: ["NFAA"] }],
  shoots: [
    { _id: "s1", sname: "NFAA State Sectional", date: "2027-01-01", venueId: "clubdenverco", associationId: null, sanctioningAssociationIds: ["NFAA"], group: { groupId: "nfaa-indoor-national-series-2027", groupName: "NFAA Indoor National Series 2027", groupType: "series", ownerAssociationId: "NFAA" } },
    { _id: "s2", sname: "NFAA Hosted Event", date: "2027-01-02", venueId: null, associationId: "NFAA", sanctioningAssociationIds: ["NFAA"] },
  ],
  shootGroups: [
    { _id: "g1", groupId: "nfaa-indoor-national-series-2027", groupName: "NFAA Indoor National Series 2027", groupType: "series", ownerAssociationId: "NFAA" },
    { _id: "g2", groupId: "tac", groupName: "TAC", groupType: "TAC" },
    { _id: "g3", groupId: "r100", groupName: "R100", groupType: "R100" },
    { _id: "g4", groupId: "nfaa-collegiate-cup-2026", groupName: "NFAA Collegiate Cup 2026", groupType: null, ownerAssociationId: "NFAA" },
  ],
});
const withIds = input => ({ ...input, shoots: input.shoots.map(record => {
  const migratedIdentity = { ...record, orgId: record.orgId ?? record.associationId, associationId: undefined };
  return { ...record, shootId: shootIdBase(migratedIdentity) };
}) });

test("migration retains Association identifiers, contact, rules, ownership, and relationships", () => {
  const plan = buildOrganizationContractPlan(withIds(base()));
  assert.deepEqual(plan.conflicts, []);
  const nfaa = plan.organizationInserts.find(record => record.orgId === "NFAA");
  assert.equal(nfaa.orgName, "National Field Archery Association");
  assert.equal(nfaa.organizationType, "Association");
  assert.equal(nfaa.rulesUrl, "https://nfaa.example/rules");
  assert.deepEqual(nfaa.contact, { email: "info@nfaa.example" });
  assert.equal(nfaa.isClaimed, true);
  assert.equal(nfaa.accOwner, "Owner");
  assert.equal(plan.organizationInserts.some(record => record.AssocID), false);
  assert.equal(plan.organizationInserts.some(record => record.assocName), false);
});

test("migration maps organizer and both canonical and embedded group ownership without changing Shoot IDs", () => {
  const plan = buildOrganizationContractPlan(withIds(base()));
  const venueShoot = plan.shootUpdates.find(item => item.before.sname === "NFAA State Sectional").after;
  const organizationShoot = plan.shootUpdates.find(item => item.before.sname === "NFAA Hosted Event").after;
  assert.equal(venueShoot.venueId, "clubdenverco");
  assert.equal(venueShoot.shootId, shootIdBase(venueShoot));
  assert.equal(venueShoot.group.ownerID, "NFAA");
  assert.equal("ownerAssociationId" in venueShoot.group, false);
  assert.equal(organizationShoot.orgId, "NFAA");
  assert.equal("associationId" in organizationShoot, false);
  assert.equal(organizationShoot.shootId, shootIdBase(organizationShoot));
});

test("TAC and R100 groups receive their confirmed Event Organization owner IDs", () => {
  const plan = buildOrganizationContractPlan(withIds(base()));
  const owners = new Map(plan.groupUpdates.map(item => [item.after.groupId, item.after.ownerID]));
  assert.equal(owners.get("tac"), "TAC");
  assert.equal(owners.get("r100"), "R100");
  assert.equal(plan.organizationInserts.find(item => item.orgId === "TAC").organizationType, "Event Organization");
  assert.equal(plan.organizationInserts.find(item => item.orgId === "R100").organizationType, "Event Organization");
});

test("migration is repeatable after applying its proposed documents", () => {
  const original = withIds(base());
  const first = buildOrganizationContractPlan(original);
  const repeated = buildOrganizationContractPlan({
    ...original,
    organizations: first.organizationInserts,
    shoots: original.shoots.map(record => first.shootUpdates.find(item => item.before._id === record._id)?.after ?? record),
    shootGroups: original.shootGroups.map(record => first.groupUpdates.find(item => item.before._id === record._id)?.after ?? record),
  });
  assert.equal(repeated.conflicts.length, 0);
  assert.equal(repeated.summary.organizationsToInsert, 0);
  assert.equal(repeated.summary.shootsToUpdate, 0);
  assert.equal(repeated.summary.shootGroupsToUpdate, 0);
});

test("conflicts are reported for identity collisions, conflicting dual fields, and unresolved owners", () => {
  const input = withIds(base());
  input.venues.push({ venueId: "TAC" });
  input.shoots[1].orgId = "IBO";
  input.shootGroups.push({ groupId: "unknown", ownerAssociationId: "missing" });
  const plan = buildOrganizationContractPlan(input);
  assert.ok(plan.conflicts.some(item => item.reason.includes("collides with a Venue")));
  assert.ok(plan.conflicts.some(item => item.reason.includes("conflicts with legacy associationId")));
  assert.ok(plan.conflicts.some(item => item.reason.includes("exactly one Venue or Organization")));
  assert.ok(plan.conflicts.some(item => item.reason.includes("exactly one Venue or Organization")));
});

test("rollback is previewable, preserves unrelated fields, and is repeatable after restoration", () => {
  const original = withIds(base());
  const forward = buildOrganizationContractPlan(original);
  const migratedShoots = original.shoots.map(record => structuredClone(forward.shootUpdates.find(item => item.before.shootId === record.shootId)?.after ?? record));
  const migratedGroups = original.shootGroups.map(record => forward.groupUpdates.find(item => item.before.groupId === record.groupId)?.after ?? record);
  const backup = { insertedOrganizations: forward.organizationInserts, shootUpdates: forward.shootUpdates, groupUpdates: forward.groupUpdates };
  const rollback = buildOrganizationContractRollbackPlan({ backup, organizations: forward.organizationInserts, shoots: migratedShoots, shootGroups: migratedGroups });
  assert.deepEqual(rollback.conflicts, []);
  assert.equal(rollback.organizationDeletes.length, forward.organizationInserts.length);
  const restored = buildOrganizationContractRollbackPlan({
    backup,
    organizations: [],
    shoots: migratedShoots.map(record => rollback.shootUpdates.find(item => item.before.shootId === record.shootId)?.after ?? record),
    shootGroups: migratedGroups.map(record => rollback.groupUpdates.find(item => item.before.groupId === record.groupId)?.after ?? record),
  });
  assert.deepEqual(restored.conflicts, []);
  assert.equal(restored.summary.organizationsToDelete, 0);
  assert.equal(restored.summary.shootsToRestore, 0);
  assert.equal(restored.summary.shootGroupsToRestore, 0);
});

test("rollback holds when a migrated field changed after migration", () => {
  const original = withIds(base());
  const forward = buildOrganizationContractPlan(original);
  const migratedShoots = original.shoots.map(record => structuredClone(forward.shootUpdates.find(item => item.before.shootId === record.shootId)?.after ?? record));
  migratedShoots[0].group.ownerID = "TAC";
  const backup = { insertedOrganizations: forward.organizationInserts, shootUpdates: forward.shootUpdates, groupUpdates: forward.groupUpdates };
  const rollback = buildOrganizationContractRollbackPlan({ backup, organizations: forward.organizationInserts, shoots: migratedShoots, shootGroups: forward.groupUpdates.map(item => item.after) });
  assert.ok(rollback.conflicts.some(item => item.reason.includes("changed since migration")));
});
