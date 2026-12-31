'use strict';

async function hasTable(client, table) {
  const result = await client.query(
    'SELECT to_regclass(format(\'%I.%I\', current_schema(), $1::text)) IS NOT NULL AS present',
    [table],
  );
  return result.rows[0].present;
}

async function recoverFirstRevision(client, uid, taskId, revision) {
  if (!await hasTable(client, 'timetag_sync_changes')) return revision;

  // Use only the contiguous live suffix of retained history. Sync logs each
  // edit in change_id order and starts a recreated task above the purge floor.
  // The matched prefix includes the anchor itself, so only earlier matches
  // can lower the floor.
  const result = await client.query(`SELECT $3::bigint - GREATEST(0, COALESCE(
      MIN(position) FILTER (WHERE deleted OR revision <> $3::bigint - position + 1) - 1,
      COUNT(*)
    ) - 1) AS first_revision
    FROM (
      SELECT revision, deleted, row_number() OVER (ORDER BY change_id DESC) AS position
      FROM timetag_sync_changes
      WHERE uid=$1 AND entity='task' AND entity_id=$2
    ) AS history`, [uid, taskId, revision]);
  return result.rows[0].first_revision;
}

async function recordLiveTask(client, uid, taskId, firstRevision) {
  await client.query(`INSERT INTO timetag_push_live_tasks(uid,task_id,first_revision) VALUES($1,$2,$3)
    ON CONFLICT(uid,task_id) DO NOTHING`, [uid, taskId, firstRevision]);
}

// Push callers hold the same account lock as Sync writes and history purge.
async function getLiveTask(client, uid, taskId) {
  const result = await client.query(`SELECT s.revision, p.first_revision,
      s.payload->>'status' AS status
    FROM timetag_sync_objects AS s
    LEFT JOIN timetag_push_live_tasks AS p ON p.uid=s.uid AND p.task_id=s.entity_id
    WHERE s.uid=$1 AND s.entity='task' AND s.entity_id=$2 AND s.deleted=false`, [uid, taskId]);
  const task = result.rows[0];
  if (task?.first_revision === null) {
    // Preserve established proof after Sync history ages out.
    task.first_revision = await recoverFirstRevision(client, uid, taskId, task.revision);
    await recordLiveTask(client, uid, taskId, task.first_revision);
  }
  return task;
}

function admitsTaskRevision(task, revision) {
  return !!task && Number.isSafeInteger(revision)
    && revision >= Number(task.first_revision) && revision <= Number(task.revision);
}

// Called only inside the authoritative Sync transaction, under the same
// account lock that serializes Push commands and the worker's dispatch.
async function applyTaskChange(client, uid, taskId, previous, revision, deleted) {
  if (!deleted) {
    if (previous && !previous.deleted) {
      const known = await client.query('SELECT 1 FROM timetag_push_live_tasks WHERE uid=$1 AND task_id=$2', [uid, taskId]);
      if (!known.rowCount) {
        // Sync has written the live object but has yet to append this edit.
        const firstRevision = await recoverFirstRevision(client, uid, taskId, previous.revision);
        await recordLiveTask(client, uid, taskId, firstRevision);
      }
    } else {
      await recordLiveTask(client, uid, taskId, revision);
    }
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
