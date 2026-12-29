'use strict';

const MAX_TERMINAL_DELIVERIES_PER_ACCOUNT = 4_096;
const FRESHNESS_MS = 75_000;
const LEGACY_IMPORT_QUEUED = 'LEGACY_IMPORT_QUEUED';
const LEGACY_IMPORT_ADVANCED = 'LEGACY_IMPORT_ADVANCED';

async function pruneTerminalDeliveries(client, uid, at) {
  const cutoff = new Date(at.valueOf() - FRESHNESS_MS);
  // A future or fresh import handoff still belongs to the live schedule.
  // Count it within the cap before ranking ordinary terminal history by age.
  await client.query(`DELETE FROM timetag_push_deliveries AS old
    WHERE old.uid=$1 AND old.state NOT IN ('queued','leased','in_flight','unknown') AND old.ctid NOT IN (
      SELECT d.ctid FROM timetag_push_deliveries AS d
      LEFT JOIN timetag_push_reminders AS r USING (uid,installation_id,reminder_id)
      WHERE d.uid=$1 AND d.state NOT IN ('queued','leased','in_flight','unknown')
      ORDER BY CASE WHEN d.state IN ('cancelled','local') AND d.last_error IN ($4,$5) AND d.due_at >= $3
        AND NOT r.account_task_deleted AND r.task_id IS NOT NULL AND r.schedule_id=d.schedule_id
        AND r.version=d.reminder_version AND r.intent_sequence IS NOT DISTINCT FROM d.intent_sequence
        AND r.record->>'enabled'='true' AND r.record->'remote'->>'state'='active'
        AND ((d.last_error=$4 AND NOT r.active AND r.task_revision IS NULL AND r.record->'remote'->>'occurrenceId'=d.occurrence_id)
          OR (d.last_error=$5 AND r.active AND r.task_revision IS NOT NULL))
        THEN 0 ELSE 1 END, d.due_at DESC, d.installation_id, d.reminder_id, d.occurrence_id LIMIT $2
    )`, [uid, MAX_TERMINAL_DELIVERIES_PER_ACCOUNT, cutoff, LEGACY_IMPORT_QUEUED, LEGACY_IMPORT_ADVANCED]);
}

module.exports = { FRESHNESS_MS, LEGACY_IMPORT_QUEUED, LEGACY_IMPORT_ADVANCED, MAX_TERMINAL_DELIVERIES_PER_ACCOUNT, pruneTerminalDeliveries };
