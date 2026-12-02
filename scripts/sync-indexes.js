// Brings every collection's indexes in line with the Mongoose schemas.
//
//   npm run db:sync-indexes                    # check duplicates, then sync
//   npm run db:sync-indexes -- --dry-run       # check duplicates + show the plan, change nothing
//
// Why a script: db.js sets autoIndex only outside production, so in production
// nothing ever creates the unique indexes the schemas declare.
//
// Two things make syncIndexes() risky, and this script guards both:
//   1. Creating a unique index FAILS if duplicate values already exist, so we look
//      for duplicates first and refuse to touch anything if we find some.
//   2. syncIndexes() DROPS indexes that are in MongoDB but not in the schema, so
//      the plan is printed before anything runs.
import mongoose from 'mongoose';

import { connectDB, disconnectDB } from '../src/config/db.js';
import '../src/models/index.js';   // User, Room, Message, RoomMember
import '../src/models/upload.js';  // Upload is not re-exported by models/index.js

const dryRun = process.argv.includes('--dry-run');

// Every unique index a schema declares, whether set on a path (`unique: true`)
// or with schema.index(..., { unique: true }).
function uniqueIndexesOf(Model) {
  return Model.schema.indexes()
    .filter(([, options]) => options?.unique)
    .map(([fields, options]) => ({ fields: Object.keys(fields), options }));
}

// Groups documents by the indexed fields; any group with more than one document
// is a duplicate that would make createIndex fail. A missing field counts as
// null, exactly like MongoDB's unique index does.
async function findDuplicates(Model, { fields }) {
  const groupId = Object.fromEntries(fields.map((f) => [f.replaceAll('.', '_'), `$${f}`]));
  return Model.aggregate([
    { $group: { _id: groupId, count: { $sum: 1 }, docIds: { $push: '$_id' } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 25 },
  ]);
}

async function main() {
  await connectDB();
  const models = Object.values(mongoose.models);
  console.log(`[sync-indexes] ${dryRun ? 'DRY RUN, ' : ''}models: ${models.map((m) => m.modelName).join(', ')}`);

  // ---- 1. duplicates: abort before changing anything ----
  let blocked = false;
  for (const Model of models) {
    for (const index of uniqueIndexesOf(Model)) {
      if (index.options.partialFilterExpression || index.options.sparse) {
        console.warn(`[sync-indexes] skipped duplicate check for ${Model.modelName}(${index.fields}): partial/sparse index`);
        continue;
      }
      const duplicates = await findDuplicates(Model, index);
      if (duplicates.length === 0) continue;

      blocked = true;
      console.error(`\n[sync-indexes] DUPLICATES in ${Model.modelName}.${index.fields.join('+')} (unique index cannot be built):`);
      for (const group of duplicates) {
        console.error(`  value ${JSON.stringify(group._id)} appears ${group.count}x, _ids: ${group.docIds.join(', ')}`);
      }
    }
  }
  if (blocked) {
    console.error('\n[sync-indexes] Fix or delete the duplicate documents above, then run this again. Nothing was changed.');
    process.exitCode = 1;
    return;
  }
  console.log('[sync-indexes] no duplicates found');

  // ---- 2. plan (and optionally apply) ----
  let failed = false;
  for (const Model of models) {
    try {
      const plan = await Model.diffIndexes();
      console.log(`\n${Model.modelName} (${Model.collection.name})`);
      console.log(`  to create: ${plan.toCreate.length ? plan.toCreate.map((i) => JSON.stringify(i)).join(', ') : 'none'}`);
      console.log(`  to DROP  : ${plan.toDrop.length ? plan.toDrop.join(', ') : 'none'}`);

      if (dryRun) continue;
      await Model.syncIndexes();
      const indexes = await Model.listIndexes();
      console.log(`  now has  : ${indexes.map((i) => i.name + (i.unique ? ' (unique)' : '')).join(', ')}`);
    } catch (error) {
      failed = true;
      console.error(`  FAILED: ${error.message}`);
    }
  }
  if (failed) process.exitCode = 1;
  else console.log(dryRun ? '\n[sync-indexes] dry run finished, nothing changed' : '\n[sync-indexes] done');
}

main()
  .catch((error) => {
    console.error('[sync-indexes] fatal:', error);
    process.exitCode = 1;
  })
  .finally(() => disconnectDB().catch(() => {}));