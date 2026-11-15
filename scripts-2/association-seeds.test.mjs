import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import AssociationV2Schema from "./models/AssociationV2Schema.mjs";
import { NATIONAL_MASTERS } from "./scrapers/associations/seedNationalAssociations.mjs";
import { NASP_ASSOCIATION } from "./scrapers/associations/seedNaspAssociation.mjs";
import { validateAssociation } from "./scrapers/associations/association-seed-utils.mjs";

const Association = mongoose.model("AssociationSeedSchemaCompatibilityTest", AssociationV2Schema);
const APPROVED_IDS = ["NFAA", "USA_ARCHERY", "ASA", "IBO", "NASP"];

test("all five approved Association seeds validate and preserve source metadata and rulebook URLs", () => {
  const records = [...NATIONAL_MASTERS, NASP_ASSOCIATION];
  assert.deepEqual(records.map(record => record.AssocID), APPROVED_IDS);

  for (const record of records) {
    assert.deepEqual(validateAssociation(record), []);
    assert.equal(Object.hasOwn(record, "source"), true);
    assert.equal(Object.hasOwn(record, "isVerified"), false);
    assert.equal(Object.hasOwn(record, "isClaimed"), false);

    const document = new Association(record);
    assert.equal(document.validateSync(), undefined, record.AssocID);
    assert.deepEqual(document.source.toObject(), record.source);
    assert.deepEqual(document.ruleBooks, record.ruleBooks);
  }
});

test("structured rulebooks validate when both source-supported fields are present", () => {
  const record = {
    ...NASP_ASSOCIATION,
    ruleBooks: [{ ruleName: "Tournament Rules", rulebookUrl: "https://example.org/rules.pdf" }],
  };
  assert.deepEqual(validateAssociation(record), []);
  assert.equal(new Association(record).validateSync(), undefined);
});

test("malformed rulebook entries remain rejected", () => {
  const record = { ...NASP_ASSOCIATION, ruleBooks: [{ rulebookUrl: "https://example.org/rules.pdf" }] };
  assert.match(validateAssociation(record).join(" "), /ruleBooks/);
  assert.ok(new Association(record).validateSync());
});
