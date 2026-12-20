require("dotenv").config();

const mongoose = require("mongoose");
const connectDB = require("../src/config/db");
const { CENTRAL_MODELS } = require("../src/config/ensureCentralIndexes");

const KEEP_CENTRAL_COLLECTIONS = new Set([
  ...CENTRAL_MODELS.map((m) => m.collection.name),
  "counters",
  "notificationtokens",
]);

(async () => {
  try {
    await connectDB();
    const db = mongoose.connection.db;
    const cols = await db.listCollections({}, { nameOnly: true }).toArray();

    let dropped = 0;
    let skippedNonEmpty = 0;

    for (const col of cols) {
      const name = col.name;
      if (!name || name.startsWith("system.") || KEEP_CENTRAL_COLLECTIONS.has(name)) {
        continue;
      }

      const count = await db.collection(name).estimatedDocumentCount();
      if (count === 0) {
        await db.dropCollection(name);
        console.log(`Dropped empty non-central collection from truebill: ${name}`);
        dropped += 1;
      } else {
        console.log(`Skipped non-empty collection (${count} docs): ${name}`);
        skippedNonEmpty += 1;
      }
    }

    console.log(
      `Done. Dropped ${dropped} empty accounting/tenant collections; kept ${skippedNonEmpty} non-empty extra collections.`,
    );
  } catch (err) {
    console.error("Cleanup error:", err?.message || err);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
})();
