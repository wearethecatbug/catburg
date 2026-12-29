'use strict';

async function hasTable(client, table) {
  const result = await client.query(
    'SELECT to_regclass(format(\'%I.%I\', current_schema(), $1::text)) IS NOT NULL AS present',
    [table],
  );
  return result.rows[0].present;
}

async function getLiveTask(client, uid, taskId) {
  const result = await client.query(`SELECT s.revision, COALESCE(p.first_revision, s.revision) AS first_revision,
      s.payload->>'status' AS status
    FROM timetag_sync_objects AS s
    LEFT JOIN timetag_push_live_tasks AS p ON p.uid=s.uid AND p.task_id=s.entity_id
    WHERE s.uid=$1 AND s.entity='task' AND s.entity_id=$2 AND s.deleted=false`, [uid, taskId]);
  return result.rows[0];
}

function admitsTaskRevision(task, revision) {
  return !!task && Number.isSafeInteger(revision)
    && revision >= Number(task.first_revision) && revision <= Number(task.revision);
}

// Called only inside the authoritative Sync transaction, under the same
// account lock that serializes Push commands and the worker's dispatch.
async function applyTaskChange(client, uid, taskId, previous, revision, deleted) {
  if (!deleted) {
    const firstRevision = previous && !previous.deleted ? previous.revision : revision;
    await client.query(`INSERT INTO timetag_push_live_tasks(uid,task_id,first_revision) VALUES($1,$2,$3)
      ON CONFLICT(uid,task_id) DO NOTHING`, [uid, taskId, firstRevision]);
    return false;
  }
  await client.query('DELETE FROM timetag_push_live_tasks WHERE uid=$1 AND task_id=$2', [uid, taskId]);
  const cancelled = await client.query(`UPDATE timetag_push_deliveries AS d
    SET state='cancelled',lease_token=NULL,lease_until=NULL
    FROM timetag_push_reminders AS r
    WHERE d.uid=r.uid AND d.installation_id=r.installation_id AND d.reminder_id=r.reminder_id
      AND r.uid=$1 AND r.task_id=$2 AND d.state IN ('queued','leased')`, [uid, taskId]);
  await client.query(`UPDATE timetag_push_reminders
    SET active=false,account_task_deleted=true,
        record=CASE WHEN active THEN record || jsonb_build_object(
          'enabled',false,'deleted',true,
          'remote', (record->'remote') || '{"state":"cancelled","cancelledBy":"task-delete"}'::jsonb
        ) ELSE record END
    WHERE uid=$1 AND task_id=$2`, [uid, taskId]);
  return cancelled.rowCount > 0;
}

module.exports = { admitsTaskRevision, applyTaskChange, getLiveTask, hasTable };
