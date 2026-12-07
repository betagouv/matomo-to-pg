// @ts-check

/**
 * @typedef {import("kysely").Kysely<import("./source").DB>} SourceDB
 * @typedef {import("kysely").Kysely<import("./target").DB>} TargetDB
 */

const BATCH_ROWS = 500;
const ACTION_BATCH = 1000;

/**
 * Get the maximum value of a column in a table
 * @param {TargetDB} targetDB
 * @param {keyof import("./target").DB} table
 * @param {string} column
 * @param {number?} idsite
 */
export const getMaxValue = async (targetDB, table, column, idsite = null) => {
  const maxRow = await targetDB
    .selectFrom(table)
    .select(
      ({ eb }) =>
        /** @type {import("kysely").AliasedExpression<number, "value">} */ (
          // @ts-ignore
          eb.fn.max(column).as("value")
        ),
    )
    .where(
      (eb) => (idsite && eb("idsite", "=", idsite)) || eb(eb.lit(1), "=", 1),
    )
    .executeTakeFirst();
  // @ts-ignore for some reason maxRow.value is a string in the result
  const maxValue = (maxRow && parseInt(maxRow.value)) || 0;
  return maxValue;
};

/**
 * Copy rows from source to target in batches
 * @param {object} options
 * @param {SourceDB} options.sourceDB
 * @param {TargetDB} options.targetDB
 * @param {string} options.sourceTable
 * @param {string} options.targetTable
 * @param {number} options.idsite
 * @param {string} options.idColumn
 * @param {number} options.startId
 * @param {(msg: string) => void} [options.log]
 * @returns {Promise<number>} The last ID processed
 */
export const copyTableBatch = async ({
  sourceDB,
  targetDB,
  sourceTable,
  targetTable,
  idsite,
  idColumn,
  startId,
  log = console.log,
}) => {
  let lastId = startId;
  let hasRows = true;

  log(`copy ${sourceTable} from ${lastId}...`);

  while (hasRows) {
    const sourceRows = await sourceDB
      // @ts-ignore
      .selectFrom(sourceTable)
      .selectAll()
      .where("idsite", "=", idsite)
      .where(idColumn, ">", lastId)
      .orderBy(idColumn)
      .limit(BATCH_ROWS)
      .execute();

    if (sourceRows.length === 0) {
      log(" - nothing to copy");
      hasRows = false;
      continue;
    }

    lastId = sourceRows[sourceRows.length - 1][idColumn];
    const insertion = await targetDB
      // @ts-ignore
      .insertInto(targetTable)
      .values(sourceRows)
      .executeTakeFirst();
    log(` - inserted ${insertion.numInsertedOrUpdatedRows}`);
  }

  return lastId;
};

/**
 * Fetch the action IDs referenced by a site's visit actions already copied to
 * the target, so the source is only read by primary key afterwards.
 * @param {TargetDB} targetDB
 * @param {number} idsite
 * @param {(msg: string) => void} [log]
 * @returns {Promise<Set<number>>}
 */
export const fetchValidActionIds = async (
  targetDB,
  idsite,
  log = console.log,
) => {
  const validActions = new Set();
  /** @type {string} */
  let lastIdlinkVa = "0";
  let totalFetched = 0;

  log(" - fetching valid action IDs...");

  while (true) {
    const batch = await targetDB
      .selectFrom("matomo.matomo_log_link_visit_action")
      .select(["idlink_va", "idaction_name", "idaction_url"])
      .where("idsite", "=", idsite)
      .where("server_time", ">=", new Date("2026-01-01"))
      .where("idlink_va", ">", lastIdlinkVa)
      .orderBy("idlink_va")
      .limit(ACTION_BATCH)
      .execute();

    if (batch.length === 0) break;

    lastIdlinkVa = batch[batch.length - 1].idlink_va;
    totalFetched += batch.length;

    // Matomo reuses an existing idaction when a page is visited again, so a
    // new visit can reference an id far below the target's current max.
    // 0 means "no action" and has no row in matomo_log_action.
    for (const r of batch) {
      if ((r.idaction_name ?? 0) > 0) validActions.add(r.idaction_name);
      if ((r.idaction_url ?? 0) > 0) validActions.add(r.idaction_url);
    }
  }
  log(
    ` - fetched ${totalFetched} rows, ${validActions.size} unique actions referenced`,
  );

  return validActions;
};

/**
 * Copy the given actions that are missing from the target
 * @param {object} options
 * @param {SourceDB} options.sourceDB
 * @param {TargetDB} options.targetDB
 * @param {Set<number>} options.validActions
 * @param {(msg: string) => void} [options.log]
 * @returns {Promise<number>} The number of actions inserted
 */
export const copyActions = async ({
  sourceDB,
  targetDB,
  validActions,
  log = console.log,
}) => {
  const chunkSize = 5000;
  const validActionsArray = Array.from(validActions).sort((a, b) => a - b);
  let inserted = 0;

  log(` - total unique actions to check: ${validActionsArray.length}`);

  for (
    let chunkIndex = 0;
    chunkIndex < validActionsArray.length;
    chunkIndex += chunkSize
  ) {
    const chunk = validActionsArray.slice(chunkIndex, chunkIndex + chunkSize);
    const processed = Math.min(chunkIndex + chunkSize, validActionsArray.length);

    const existingRows = await targetDB
      .selectFrom("matomo.matomo_log_action")
      .select("idaction")
      .where("idaction", "in", chunk)
      .execute();
    const existing = new Set(existingRows.map((r) => Number(r.idaction)));
    const missing = chunk.filter((id) => !existing.has(id));

    if (missing.length === 0) {
      log(` - nothing missing (${processed}/${validActionsArray.length})`);
      continue;
    }

    const sourceRows = await sourceDB
      .selectFrom("matomo_log_action")
      .selectAll()
      .where("idaction", "in", missing)
      .orderBy("idaction")
      .execute();

    if (sourceRows.length === 0) {
      log(` - ${missing.length} missing actions not found in source`);
      continue;
    }

    const insertion = await targetDB
      .insertInto("matomo.matomo_log_action")
      .values(sourceRows)
      .onConflict((oc) => oc.column("idaction").doNothing())
      .executeTakeFirst();
    inserted += Number(insertion.numInsertedOrUpdatedRows ?? 0);
    log(
      ` - inserted ${insertion.numInsertedOrUpdatedRows} (${processed}/${validActionsArray.length})`,
    );
  }

  if (inserted === 0) log("nothing to copy");
  return inserted;
};

/**
 * Import site data from Matomo MySQL to PostgreSQL
 * @param {object} options
 * @param {SourceDB} options.sourceDB
 * @param {TargetDB} options.targetDB
 * @param {number} options.idsite
 * @param {(msg: string) => void} [options.log]
 */
export const importSite = async ({
  sourceDB,
  targetDB,
  idsite,
  log = console.log,
}) => {
  let lastVisitId = await getMaxValue(
    targetDB,
    "matomo.matomo_log_visit",
    "idvisit",
    idsite,
  );
  let lastConversionId = await getMaxValue(
    targetDB,
    "matomo.matomo_log_conversion",
    "idvisit",
    idsite,
  );
  let lastVisitActionId = await getMaxValue(
    targetDB,
    "matomo.matomo_log_link_visit_action",
    "idlink_va",
    idsite,
  );
  // Copy visits
  lastVisitId = await copyTableBatch({
    sourceDB,
    targetDB,
    sourceTable: "matomo_log_visit",
    targetTable: "matomo.matomo_log_visit",
    idsite,
    idColumn: "idvisit",
    startId: lastVisitId,
    log,
  });
  log("\n");

  // Copy conversions
  lastConversionId = await copyTableBatch({
    sourceDB,
    targetDB,
    sourceTable: "matomo_log_conversion",
    targetTable: "matomo.matomo_log_conversion",
    idsite,
    idColumn: "idvisit",
    startId: lastConversionId,
    log,
  });
  log("\n");

  // Copy link visit actions
  lastVisitActionId = await copyTableBatch({
    sourceDB,
    targetDB,
    sourceTable: "matomo_log_link_visit_action",
    targetTable: "matomo.matomo_log_link_visit_action",
    idsite,
    idColumn: "idlink_va",
    startId: lastVisitActionId,
    log,
  });
  log("\n");

  // Copy actions
  log("copy matomo_log_action...");
  const validActions = await fetchValidActionIds(targetDB, idsite, log);
  await copyActions({
    sourceDB,
    targetDB,
    validActions,
    log,
  });

  console.table({
    lastVisitId,
    lastConversionId,
    lastVisitActionId,
  });
};
