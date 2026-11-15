import mongoose from "mongoose";
import { V2_GROUP_TYPES } from "./ShootV2Schema.mjs";

const ShootGroupV2Schema = new mongoose.Schema(
  {
    groupId: { type: String, required: true, unique: true, trim: true },
    groupName: { type: String, required: true, trim: true },
    groupType: {
      type: String,
      enum: [...V2_GROUP_TYPES, null],
      default: null,
    },
    // Canonical Association.AssocID that owns/publishes this program.
    ownerAssociationId: { type: String, default: null, trim: true },
    description: { type: String, default: null, trim: true },
    source: {
      name: { type: String, default: null },
      url: { type: String, default: null },
      externalId: { type: String, default: null },
    },
  },
  {
    collection: "shootGroups",
    strict: "throw",
    timestamps: true,
  }
);

export default ShootGroupV2Schema;
