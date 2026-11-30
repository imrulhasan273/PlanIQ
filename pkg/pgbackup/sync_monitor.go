package pgbackup

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"

	"github.com/imrulhasan273/PlanIQ/pkg/livedb"
)

// FetchPgSyncOverview inspects physical streaming, replication slots, publications, subscriptions,
// and active backup/clone streams, and builds a per-database sync posture table.
func FetchPgSyncOverview(ctx context.Context, cfg livedb.ConnectionConfig, targetDB string) (*PgSyncOverview, error) {
	qCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()

	dbName := strings.TrimSpace(targetDB)
	if dbName == "" {
		dbName = strings.TrimSpace(cfg.Database)
	}
	if dbName == "" {
		dbName = "postgres"
	}

	db, err := sql.Open("pgx", buildReadOnlyPGConnStr(cfg, dbName))
	if err != nil {
		return nil, err
	}
	defer db.Close()

	if err := db.PingContext(qCtx); err != nil {
		return nil, err
	}

	out := &PgSyncOverview{
		Senders:         make([]PgReplicationSender, 0),
		Slots:           make([]PgReplicationSlot, 0),
		Publications:    make([]PgPublicationInfo, 0),
		Subscriptions:   make([]PgSubscriptionInfo, 0),
		SubTableSyncs:   make([]PgSubTableSync, 0),
		PublishedTables: make([]PgPublishedTableHealth, 0),
		SubErrors:       make([]PgSubscriptionErrorStat, 0),
		DbConflicts:     make([]PgDbConflictStat, 0),
		ActiveStreams:   make([]PgActiveStreamInfo, 0),
		Databases:       make([]PgDatabaseSyncStatus, 0),
		CheckedAt:       time.Now().UTC().Format(time.RFC3339),
	}

	// 1. Instance role & WAL configuration
	_ = db.QueryRowContext(qCtx, `SELECT pg_is_in_recovery()`).Scan(&out.IsInRecovery)
	if out.IsInRecovery {
		out.ServerRole = "Standby (Read-Only)"
		_ = db.QueryRowContext(qCtx, `
			SELECT
				COALESCE(pg_last_wal_replay_lsn()::text, pg_last_wal_receive_lsn()::text, ''),
				COALESCE(pg_is_wal_replay_paused(), false)
		`).Scan(&out.CurrentWalLSN, &out.ReplayPaused)
	} else {
		out.ServerRole = "Primary (Read-Write)"
		_ = db.QueryRowContext(qCtx, `SELECT COALESCE(pg_current_wal_lsn()::text, '')`).Scan(&out.CurrentWalLSN)
	}

	_ = db.QueryRowContext(qCtx, `SHOW wal_level`).Scan(&out.WalLevel)
	_ = db.QueryRowContext(qCtx, `SHOW synchronous_commit`).Scan(&out.SynchronousCommit)
	_ = db.QueryRowContext(qCtx, `SHOW synchronous_standby_names`).Scan(&out.SynchronousStandbyNames)
	_ = db.QueryRowContext(qCtx, `SELECT COALESCE(NULLIF(current_setting('max_wal_senders', true), '')::int, 0), COALESCE(NULLIF(current_setting('max_replication_slots', true), '')::int, 0)`).Scan(&out.MaxWalSenders, &out.MaxReplicationSlots)

	// 2. Standby WAL receiver (if in recovery)
	if out.IsInRecovery {
		var wr PgWalReceiverInfo
		err := db.QueryRowContext(qCtx, `
			SELECT
				COALESCE(status, ''),
				COALESCE(sender_host, ''),
				COALESCE(sender_port, 0),
				COALESCE(slot_name, ''),
				COALESCE(received_lsn::text, ''),
				COALESCE(latest_end_lsn::text, ''),
				COALESCE(to_char(last_msg_receipt_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), '')
			FROM pg_stat_wal_receiver
			LIMIT 1;
		`).Scan(&wr.Status, &wr.SenderHost, &wr.SenderPort, &wr.SlotName, &wr.ReceivedLSN, &wr.LatestEndLSN, &wr.LastMsgReceiptTime)
		if err == nil && wr.Status != "" {
			out.WalReceiver = &wr
		}
	}

	// 3. Physical & Logical WAL senders (pg_stat_replication)
	if rows, err := db.QueryContext(qCtx, `
		SELECT
			pid,
			COALESCE(usename, ''),
			COALESCE(application_name, ''),
			COALESCE(host(client_addr), client_hostname, 'local'),
			COALESCE(state, ''),
			COALESCE(sync_state, 'async'),
			COALESCE(sent_lsn::text, ''),
			COALESCE(write_lsn::text, ''),
			COALESCE(flush_lsn::text, ''),
			COALESCE(replay_lsn::text, ''),
			COALESCE(write_lag::text, ''),
			COALESCE(flush_lag::text, ''),
			COALESCE(replay_lag::text, ''),
			CASE
				WHEN NOT pg_is_in_recovery() AND replay_lsn IS NOT NULL
				THEN GREATEST(0, pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn)::bigint)
				WHEN NOT pg_is_in_recovery() AND sent_lsn IS NOT NULL
				THEN GREATEST(0, pg_wal_lsn_diff(pg_current_wal_lsn(), sent_lsn)::bigint)
				ELSE 0
			END AS lag_bytes,
			COALESCE(to_char(reply_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), '')
		FROM pg_stat_replication
		ORDER BY pid;
	`); err == nil {
		for rows.Next() {
			var s PgReplicationSender
			if rows.Scan(
				&s.PID, &s.Username, &s.ApplicationName, &s.ClientAddr,
				&s.State, &s.SyncState, &s.SentLSN, &s.WriteLSN, &s.FlushLSN,
				&s.ReplayLSN, &s.WriteLag, &s.FlushLag, &s.ReplayLag,
				&s.LagBytes, &s.ReplyTime,
			) == nil {
				out.Senders = append(out.Senders, s)
			}
		}
		rows.Close()
	}

	// 4. Replication slots (pg_replication_slots)
	if rows, err := db.QueryContext(qCtx, `
		SELECT
			slot_name,
			COALESCE(plugin, ''),
			COALESCE(slot_type, ''),
			COALESCE(database, ''),
			active,
			COALESCE(active_pid, 0),
			COALESCE(restart_lsn::text, ''),
			COALESCE(confirmed_flush_lsn::text, ''),
			COALESCE(wal_status, ''),
			CASE
				WHEN NOT pg_is_in_recovery() AND restart_lsn IS NOT NULL
				THEN GREATEST(0, pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::bigint)
				ELSE 0
			END AS retained_bytes
		FROM pg_replication_slots
		ORDER BY slot_name;
	`); err == nil {
		for rows.Next() {
			var sl PgReplicationSlot
			if rows.Scan(
				&sl.SlotName, &sl.Plugin, &sl.SlotType, &sl.Database,
				&sl.Active, &sl.ActivePID, &sl.RestartLSN, &sl.ConfirmedFlushLSN,
				&sl.WalStatus, &sl.RetainedBytes,
			) == nil {
				out.Slots = append(out.Slots, sl)
			}
		}
		rows.Close()
	}

	// 5. Publications in the connected database
	if rows, err := db.QueryContext(qCtx, `
		SELECT
			p.pubname,
			p.puballtables,
			p.pubinsert,
			p.pubupdate,
			p.pubdelete,
			p.pubtruncate,
			COALESCE((SELECT count(*) FROM pg_publication_tables pt WHERE pt.pubname = p.pubname), 0) AS tbl_cnt
		FROM pg_publication p
		ORDER BY p.pubname;
	`); err == nil {
		for rows.Next() {
			var pub PgPublicationInfo
			pub.Database = dbName
			pub.Tables = make([]string, 0)
			if rows.Scan(
				&pub.PubName, &pub.AllTables, &pub.Insert, &pub.Update,
				&pub.Delete, &pub.Truncate, &pub.TableCount,
			) == nil {
				out.Publications = append(out.Publications, pub)
			}
		}
		rows.Close()
	}

	// 6. Subscriptions (cluster-wide pg_stat_subscription, resolve actual subscriber datname via pg_stat_activity)
	if rows, err := db.QueryContext(qCtx, `
		SELECT
			COALESCE(s.subname, ''),
			COALESCE(s.pid, 0),
			COALESCE(NULLIF(a.datname, ''), $1),
			COALESCE(s.received_lsn::text, ''),
			COALESCE(s.latest_end_lsn::text, ''),
			COALESCE(to_char(s.last_msg_send_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), ''),
			COALESCE(to_char(s.last_msg_receipt_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), '')
		FROM pg_stat_subscription s
		LEFT JOIN pg_stat_activity a ON a.pid = s.pid
		ORDER BY s.subname;
	`, dbName); err == nil {
		for rows.Next() {
			var sub PgSubscriptionInfo
			if rows.Scan(
				&sub.SubName, &sub.PID, &sub.Database, &sub.ReceivedLSN, &sub.LatestEndLSN,
				&sub.LastMsgSendTime, &sub.LastMsgReceiptTime,
			) == nil {
				sub.Enabled = sub.PID > 0
				out.Subscriptions = append(out.Subscriptions, sub)
			}
		}
		rows.Close()
	}

	// 7. Live streaming / dump / restore / clone / WAL activity
	if rows, err := db.QueryContext(qCtx, `
		SELECT
			pid,
			COALESCE(datname, ''),
			COALESCE(usename, ''),
			COALESCE(application_name, ''),
			COALESCE(host(client_addr), 'local'),
			COALESCE(backend_type, ''),
			COALESCE(state, ''),
			COALESCE(to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), ''),
			COALESCE(left(query, 180), '')
		FROM pg_stat_activity
		WHERE pid <> pg_backend_pid()
		  AND application_name NOT LIKE 'PlanIQ-%'
		  AND (
			backend_type IN ('walsender', 'walreceiver', 'logical replication worker')
			OR application_name ILIKE ANY(ARRAY['%pg_dump%', '%pg_restore%', '%pg_basebackup%'])
		  )
		ORDER BY backend_start DESC
		LIMIT 40;
	`); err == nil {
		for rows.Next() {
			var st PgActiveStreamInfo
			if rows.Scan(
				&st.PID, &st.Database, &st.Username, &st.ApplicationName,
				&st.ClientAddr, &st.BackendType, &st.State, &st.BackendStart, &st.Query,
			) == nil {
				out.ActiveStreams = append(out.ActiveStreams, st)
			}
		}
		rows.Close()
	}

	// 8. Per-database sync mapping
	// Separate logical replication senders (tied to a single database's logical slot)
	// from cluster-wide physical streaming senders.
	logicalSenderPIDs := make(map[int]string)
	for _, sl := range out.Slots {
		if sl.SlotType == "logical" && sl.ActivePID > 0 {
			logicalSenderPIDs[sl.ActivePID] = sl.Database
		}
	}

	physicalSenders := make([]PgReplicationSender, 0, len(out.Senders))
	physicalTargets := make([]string, 0, len(out.Senders))
	hasSyncSender := false
	hasStreamingSender := false
	var maxPhysicalLag int64
	for _, s := range out.Senders {
		if _, isLogical := logicalSenderPIDs[s.PID]; isLogical {
			continue
		}
		physicalSenders = append(physicalSenders, s)
		label := fmt.Sprintf("%s (%s · %s)", s.ApplicationName, s.ClientAddr, s.SyncState)
		if s.ApplicationName == "" {
			label = fmt.Sprintf("%s (%s)", s.ClientAddr, s.SyncState)
		}
		physicalTargets = append(physicalTargets, label)
		if s.State == "streaming" {
			hasStreamingSender = true
		}
		if s.SyncState == "sync" || s.SyncState == "quorum" {
			hasSyncSender = true
		}
		if s.LagBytes > maxPhysicalLag {
			maxPhysicalLag = s.LagBytes
		}
	}

	if rows, err := db.QueryContext(qCtx, `
		SELECT datname, pg_database_size(datname)
		FROM pg_database
		WHERE NOT datistemplate
		ORDER BY datname;
	`); err == nil {
		for rows.Next() {
			var dName string
			var dSize int64
			if rows.Scan(&dName, &dSize) != nil {
				continue
			}

			var dbSlots []PgReplicationSlot
			for _, sl := range out.Slots {
				if sl.Database == dName {
					dbSlots = append(dbSlots, sl)
				}
			}
			pubCount := 0
			if dName == dbName {
				pubCount = len(out.Publications)
			}
			subCount := 0
			for _, sub := range out.Subscriptions {
				if sub.Database == dName {
					subCount++
				}
			}

			targets := make([]string, 0)
			targets = append(targets, physicalTargets...)
			for _, sl := range dbSlots {
				stateStr := "inactive"
				if sl.Active {
					stateStr = "active"
				}
				targets = append(targets, fmt.Sprintf("slot:%s (%s · %s)", sl.SlotName, sl.SlotType, stateStr))
			}

			syncType := "Standalone (No Active Sync)"
			syncState := "Standalone"
			syncMode := "none"
			lagBytes := maxPhysicalLag

			hasLogical := len(dbSlots) > 0 || pubCount > 0
			hasPhysical := len(physicalSenders) > 0

			if out.IsInRecovery {
				syncType = "Standby (Physical Replay)"
				if out.ReplayPaused {
					syncState = "Paused"
				} else if out.WalReceiver != nil && out.WalReceiver.Status == "streaming" {
					syncState = "Streaming"
				} else {
					syncState = "Standby"
				}
				syncMode = "replay"
				if out.WalReceiver != nil {
					targets = append(targets, fmt.Sprintf("upstream %s:%d", out.WalReceiver.SenderHost, out.WalReceiver.SenderPort))
				}
			} else if hasPhysical && hasLogical {
				syncType = "Physical + Logical"
				if hasSyncSender {
					syncState = "Synchronized"
					syncMode = "sync"
				} else if hasStreamingSender {
					syncState = "Streaming"
					syncMode = "async"
				} else {
					syncState = "Catchup"
					syncMode = "async"
				}
			} else if hasPhysical {
				syncType = "Physical Streaming (Cluster)"
				if hasSyncSender {
					syncState = "Synchronized"
					syncMode = "sync"
				} else if hasStreamingSender {
					syncState = "Streaming"
					syncMode = "async"
				} else {
					syncState = "Catchup"
					syncMode = "async"
				}
			} else if hasLogical {
				syncType = "Logical Publisher"
				activeSlot := false
				for _, sl := range dbSlots {
					if sl.Active {
						activeSlot = true
					}
					if sl.RetainedBytes > lagBytes {
						lagBytes = sl.RetainedBytes
					}
				}
				if activeSlot {
					syncState = "Streaming"
				} else {
					syncState = "Configured"
				}
				syncMode = "logical"
			} else if subCount > 0 {
				syncType = "Logical Subscriber"
				syncState = "Subscribed"
				syncMode = "logical"
			}

			out.Databases = append(out.Databases, PgDatabaseSyncStatus{
				Database:          dName,
				SizeBytes:         dSize,
				SyncType:          syncType,
				SyncState:         syncState,
				SyncMode:          syncMode,
				Targets:           targets,
				LagBytes:          lagBytes,
				PublicationCount:  pubCount,
				SubscriptionCount: subCount,
				SlotCount:         len(dbSlots),
			})
		}
		rows.Close()
	}

	// 9. WAL directory footprint & archiver health
	_ = db.QueryRowContext(qCtx, `
		SELECT
			COALESCE(current_setting('wal_keep_size', true), ''),
			COALESCE(current_setting('max_slot_wal_keep_size', true), ''),
			COALESCE(current_setting('archive_mode', true), 'off')
	`).Scan(&out.WalHealth.WalKeepSize, &out.WalHealth.MaxSlotWalKeepSize, &out.WalHealth.ArchiveMode)

	_ = db.QueryRowContext(qCtx, `
		SELECT
			COALESCE(archived_count, 0),
			COALESCE(failed_count, 0),
			COALESCE(last_archived_wal, ''),
			COALESCE(to_char(last_archived_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), ''),
			COALESCE(last_failed_wal, '')
		FROM pg_stat_archiver
		LIMIT 1;
	`).Scan(
		&out.WalHealth.ArchivedCount,
		&out.WalHealth.FailedCount,
		&out.WalHealth.LastArchivedWal,
		&out.WalHealth.LastArchivedTime,
		&out.WalHealth.LastFailedWal,
	)

	_ = db.QueryRowContext(qCtx, `
		SELECT COALESCE(SUM(size), 0)::bigint, COUNT(*)::int
		FROM pg_ls_waldir();
	`).Scan(&out.WalHealth.WalDirBytes, &out.WalHealth.WalFileCount)

	// 10. Per-table logical subscription sync state (pg_subscription_rel)
	if rows, err := db.QueryContext(qCtx, `
		SELECT
			s.subname,
			n.nspname,
			c.relname,
			sr.srsubstate::text,
			COALESCE(sr.srsublsn::text, '')
		FROM pg_subscription_rel sr
		JOIN pg_subscription s ON s.oid = sr.srsubid
		JOIN pg_class c ON c.oid = sr.srrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		ORDER BY s.subname, n.nspname, c.relname
		LIMIT 1000;
	`); err == nil {
		for rows.Next() {
			var t PgSubTableSync
			if rows.Scan(&t.SubName, &t.Schema, &t.TableName, &t.SyncStateRaw, &t.LSN) == nil {
				switch t.SyncStateRaw {
				case "i":
					t.SyncState = "Initializing"
				case "d":
					t.SyncState = "Copying Data"
				case "f":
					t.SyncState = "Finished Copy"
				case "s":
					t.SyncState = "Synchronized"
				case "r":
					t.SyncState = "Ready (Streaming)"
				default:
					t.SyncState = t.SyncStateRaw
				}
				out.SubTableSyncs = append(out.SubTableSyncs, t)
			}
		}
		rows.Close()
	}

	// 11. Published tables & Primary Key / REPLICA IDENTITY health
	if rows, err := db.QueryContext(qCtx, `
		SELECT
			pt.pubname,
			pt.schemaname,
			pt.tablename,
			CASE c.relreplident
				WHEN 'd' THEN 'default'
				WHEN 'n' THEN 'nothing'
				WHEN 'f' THEN 'full'
				WHEN 'i' THEN 'index'
				ELSE c.relreplident::text
			END AS repl_ident,
			EXISTS (
				SELECT 1 FROM pg_index ix
				WHERE ix.indrelid = c.oid AND ix.indisprimary
			) AS has_pk
		FROM pg_publication_tables pt
		JOIN pg_namespace n ON n.nspname = pt.schemaname
		JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = pt.tablename
		ORDER BY pt.pubname, pt.schemaname, pt.tablename
		LIMIT 2000;
	`); err == nil {
		for rows.Next() {
			var pth PgPublishedTableHealth
			if rows.Scan(&pth.PubName, &pth.Schema, &pth.TableName, &pth.ReplicaIdentity, &pth.HasPrimaryKey) == nil {
				if !pth.HasPrimaryKey && pth.ReplicaIdentity != "full" && pth.ReplicaIdentity != "index" {
					pth.Warning = "Missing PK & REPLICA IDENTITY != FULL (UPDATE/DELETE will fail)"
				}
				out.PublishedTables = append(out.PublishedTables, pth)
			}
		}
		rows.Close()
	}

	// 12. Subscription error stats (PG 15+, gracefully skipped on PG 14)
	if rows, err := db.QueryContext(qCtx, `
		SELECT
			COALESCE(subname, ''),
			COALESCE(apply_error_count, 0),
			COALESCE(sync_error_count, 0),
			COALESCE(to_char(stats_reset AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), '')
		FROM pg_stat_subscription_stats
		ORDER BY subname;
	`); err == nil {
		for rows.Next() {
			var se PgSubscriptionErrorStat
			if rows.Scan(&se.SubName, &se.ApplyErrorCount, &se.SyncErrorCount, &se.StatsReset) == nil {
				out.SubErrors = append(out.SubErrors, se)
			}
		}
		rows.Close()
	}

	// 13. Standby database conflicts (pg_stat_database_conflicts)
	if rows, err := db.QueryContext(qCtx, `
		SELECT
			datname,
			COALESCE(confl_tablespace, 0),
			COALESCE(confl_lock, 0),
			COALESCE(confl_snapshot, 0),
			COALESCE(confl_bufferpin, 0),
			COALESCE(confl_deadlock, 0)
		FROM pg_stat_database_conflicts
		WHERE datname NOT LIKE 'template%'
		ORDER BY datname;
	`); err == nil {
		for rows.Next() {
			var dc PgDbConflictStat
			if rows.Scan(
				&dc.Database, &dc.ConflTablespace, &dc.ConflLock,
				&dc.ConflSnapshot, &dc.ConflBufferpin, &dc.ConflDeadlock,
			) == nil {
				dc.TotalConflicts = dc.ConflTablespace + dc.ConflLock + dc.ConflSnapshot + dc.ConflBufferpin + dc.ConflDeadlock
				out.DbConflicts = append(out.DbConflicts, dc)
			}
		}
		rows.Close()
	}

	return out, nil
}

func buildReadWritePGConnStr(cfg livedb.ConnectionConfig, overrideDB string) string {
	raw := buildReadOnlyPGConnStr(cfg, overrideDB)
	raw = strings.Replace(raw, "&default_transaction_read_only=on", "", 1)
	raw = strings.Replace(raw, "default_transaction_read_only=on&", "", 1)
	raw = strings.Replace(raw, "PlanIQ-Backup-Catalog", "PlanIQ-Sync-Setup", 1)
	return raw
}

// ExecutePgSyncSQL executes replication/pub-sub DDL statements (CREATE PUBLICATION, CREATE SUBSCRIPTION,
// pg_create_logical_replication_slot, ALTER SYSTEM, etc.) individually without wrapping in a transaction block,
// since PostgreSQL forbids CREATE SUBSCRIPTION / ALTER SYSTEM inside a transaction.
func ExecutePgSyncSQL(ctx context.Context, cfg livedb.ConnectionConfig, targetDB string, sqlText string) (string, error) {
	qCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()

	dbName := strings.TrimSpace(targetDB)
	if dbName == "" {
		dbName = strings.TrimSpace(cfg.Database)
	}
	if dbName == "" {
		dbName = "postgres"
	}

	db, err := sql.Open("pgx", buildReadWritePGConnStr(cfg, dbName))
	if err != nil {
		return "", err
	}
	defer db.Close()

	if err := db.PingContext(qCtx); err != nil {
		return "", err
	}

	// Split by semicolon outside single quotes for multi-statement scripts
	var stmts []string
	var cur strings.Builder
	inQuote := false
	for i := 0; i < len(sqlText); i++ {
		ch := sqlText[i]
		if ch == '\'' {
			inQuote = !inQuote
		}
		if ch == ';' && !inQuote {
			s := strings.TrimSpace(cur.String())
			if s != "" && !strings.HasPrefix(s, "--") {
				stmts = append(stmts, s)
			}
			cur.Reset()
			continue
		}
		cur.WriteByte(ch)
	}
	if rem := strings.TrimSpace(cur.String()); rem != "" && !strings.HasPrefix(rem, "--") {
		stmts = append(stmts, rem)
	}

	if len(stmts) == 0 {
		return "", fmt.Errorf("no executable SQL statements provided")
	}

	for _, stmt := range stmts {
		if _, err := db.ExecContext(qCtx, stmt); err != nil {
			return "", fmt.Errorf("%w (statement: %s)", err, stmt)
		}
	}
	return fmt.Sprintf("Executed %d statement(s) on %s", len(stmts), dbName), nil
}

// ResetPgDbSyncToStandalone removes all subscriptions & publications on targetDB,
// drops all replication slots, and optionally resets wal_level back to 'replica'.
func ResetPgDbSyncToStandalone(ctx context.Context, cfg livedb.ConnectionConfig, targetDB string, resetWalLevel bool) (string, error) {
	qCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()

	dbName := strings.TrimSpace(targetDB)
	if dbName == "" {
		dbName = strings.TrimSpace(cfg.Database)
	}
	if dbName == "" {
		dbName = "postgres"
	}

	db, err := sql.Open("pgx", buildReadWritePGConnStr(cfg, dbName))
	if err != nil {
		return "", err
	}
	defer db.Close()

	if err := db.PingContext(qCtx); err != nil {
		return "", err
	}

	qIdent := func(s string) string {
		return `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
	}

	droppedSubs := 0
	if rows, err := db.QueryContext(qCtx, `SELECT subname FROM pg_stat_subscription WHERE subname IS NOT NULL`); err == nil {
		var subs []string
		for rows.Next() {
			var name string
			if rows.Scan(&name) == nil && name != "" {
				subs = append(subs, name)
			}
		}
		rows.Close()
		for _, name := range subs {
			_, _ = db.ExecContext(qCtx, fmt.Sprintf("ALTER SUBSCRIPTION %s DISABLE", qIdent(name)))
			_, _ = db.ExecContext(qCtx, fmt.Sprintf("ALTER SUBSCRIPTION %s SET (slot_name = NONE)", qIdent(name)))
			if _, err := db.ExecContext(qCtx, fmt.Sprintf("DROP SUBSCRIPTION IF EXISTS %s", qIdent(name))); err == nil {
				droppedSubs++
			}
		}
	}

	droppedPubs := 0
	if rows, err := db.QueryContext(qCtx, `SELECT pubname FROM pg_publication`); err == nil {
		var pubs []string
		for rows.Next() {
			var name string
			if rows.Scan(&name) == nil && name != "" {
				pubs = append(pubs, name)
			}
		}
		rows.Close()
		for _, name := range pubs {
			if _, err := db.ExecContext(qCtx, fmt.Sprintf("DROP PUBLICATION IF EXISTS %s", qIdent(name))); err == nil {
				droppedPubs++
			}
		}
	}

	droppedSlots := 0
	if rows, err := db.QueryContext(qCtx, `SELECT slot_name, active, COALESCE(active_pid, 0) FROM pg_replication_slots`); err == nil {
		type slotItem struct {
			name   string
			active bool
			pid    int
		}
		var slots []slotItem
		for rows.Next() {
			var it slotItem
			if rows.Scan(&it.name, &it.active, &it.pid) == nil && it.name != "" {
				slots = append(slots, it)
			}
		}
		rows.Close()
		for _, sl := range slots {
			if sl.active && sl.pid > 0 {
				_, _ = db.ExecContext(qCtx, `SELECT pg_terminate_backend($1)`, sl.pid)
				time.Sleep(150 * time.Millisecond)
			}
			if _, err := db.ExecContext(qCtx, `SELECT pg_drop_replication_slot($1)`, sl.name); err == nil {
				droppedSlots++
			}
		}
	}

	// Terminate any active walsender / logical replication worker backends
	terminatedStreams := 0
	if rows, err := db.QueryContext(qCtx, `
		SELECT pid FROM pg_stat_activity
		WHERE pid <> pg_backend_pid()
		  AND backend_type IN ('walsender', 'logical replication worker')
	`); err == nil {
		var pids []int
		for rows.Next() {
			var p int
			if rows.Scan(&p) == nil && p > 0 {
				pids = append(pids, p)
			}
		}
		rows.Close()
		for _, p := range pids {
			if _, err := db.ExecContext(qCtx, `SELECT pg_terminate_backend($1)`, p); err == nil {
				terminatedStreams++
			}
		}
		if terminatedStreams > 0 {
			time.Sleep(150 * time.Millisecond)
		}
	}

	walMsg := ""
	if resetWalLevel {
		var remainingLogicalSlots int
		_ = db.QueryRowContext(qCtx, `SELECT COUNT(*) FROM pg_replication_slots WHERE slot_type = 'logical'`).Scan(&remainingLogicalSlots)
		if remainingLogicalSlots == 0 {
			if _, err := db.ExecContext(qCtx, `ALTER SYSTEM SET wal_level = 'replica'`); err == nil {
				walMsg = "; wal_level staged to 'replica' (takes effect on next PostgreSQL restart)"
			}
		} else {
			walMsg = fmt.Sprintf("; kept wal_level = 'logical' (%d logical slot(s) still exist — drop subscriptions on subscriber DBs first)", remainingLogicalSlots)
		}
	}

	return fmt.Sprintf("Reset %s to Standalone: dropped %d subscription(s), %d publication(s), %d slot(s), terminated %d stream(s)%s.", dbName, droppedSubs, droppedPubs, droppedSlots, terminatedStreams, walMsg), nil
}
