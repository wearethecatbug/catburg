'use strict';

const MAX_TERMINAL_DELIVERIES_PER_ACCOUNT = 4_096;

async function pruneTerminalDeliveries(client, uid) {
  await client.query(`DELETE FROM timetag_push_deliveries
    WHERE uid=$1 AND state NOT IN ('queued','leased','in_flight','unknown') AND ctid NOT IN (
      SELECT ctid FROM timetag_push_deliveries
      WHERE uid=$1 AND state NOT IN ('queued','leased','in_flight','unknown')
      ORDER BY due_at DESC LIMIT $2
    )`, [uid, MAX_TERMINAL_DELIVERIES_PER_ACCOUNT]);
}

module.exports = { MAX_TERMINAL_DELIVERIES_PER_ACCOUNT, pruneTerminalDeliveries };
