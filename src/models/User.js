const mongoose = require("mongoose");

const schema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },

    email: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },

    phone: {
      type: String,
      trim: true,
      default: null,
    },

    password: {
      type: String,
      required: true,
      select: false,
    },

    // username: {
    //   type: String,
    //   lowercase: true,
    //   trim: true,
    //   sparse: true,
    // },
    username: {
      type: String,
      lowercase: true,
      trim: true,
    },

    platformRole: {
      type: String,
      enum: ["developer", "support", "tenant"],
      default: "tenant",
      index: true,
    },

    role: {
      type: String,
      default: "admin",
      index: true,
    },

    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      default: null,
      index: true,
    },

    primaryTenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      default: null,
      index: true,
    },

    tenants: [
      {
        tenantId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Tenant",
        },
        role: {
          type: String,
          default: "admin",
        },
        isDefault: {
          type: Boolean,
          default: false,
        },
        joinedAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],

    clientCode: {
      type: String,
      default: null,
      index: true,
    },

    developerCode: {
      type: String,
      default: null,
      index: true,
    },

    permissions: {
      type: [String],
      default: [],
    },

    hasCustomPermissions: {
      type: Boolean,
      default: false,
    },

    isActive: {
      type: Boolean,
      default: true,
    },

    tourCompleted: {
      type: Boolean,
      default: false,
    },

    lastLoginAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true },
);

schema.index({ email: 1 }, { unique: true });
schema.index({ phone: 1 }, { sparse: true });
// schema.index({ username: 1 }, { unique: true, sparse: true });p
schema.index({ tenantId: 1, email: 1 });
schema.index({ tenantId: 1, isActive: 1 });

schema.set("toJSON", {
  transform(doc, ret) {
    delete ret.password;
    return ret;
  },
});

module.exports = mongoose.model("User", schema);
