package pgbackup

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"

	"github.com/imrulhasan273/PlanIQ/pkg/livedb"
)

// PreflightLockInfo describes an active lock or long query that may stall pg_dump.
type PreflightLockInfo struct {
	PID         int    `json:"pid"`
	Username    string `json:"usename"`
	Mode        string `json:"mode"`
	Relation    string `json:"relation"`
	DurationSec int64  `json:"durationSec"`
	State       string `json:"state"`
	Query       string `json:"query"`
}

// PreflightReport summarizes lock/long-query readiness before running a backup.
type PreflightReport struct {
	HasBlockingLocks  bool                `json:"hasBlockingLocks"`
	BlockingLockCount int                 `json:"blockingLockCount"`
	LongQueryCount    int                 `json:"longQueryCount"`
	Locks             []PreflightLockInfo `json:"locks"`
	Recommendation    string              `json:"recommendation"`
	CheckedAt         string              `json:"checkedAt"`
}

// BackupFileEntry represents a backup file or directory found in a storage folder.
type BackupFileEntry struct {
	Name        string `json:"name"`
	Path        string `json:"path"`
	Kind        string `json:"kind"` // "dump" | "tar" | "sql" | "enc" | "dir" | "other"
	SizeBytes   int64  `json:"sizeBytes"`
	ModTime     string `json:"modTime"`
	HasSha256   bool   `json:"hasSha256"`
	IsEncrypted bool   `json:"isEncrypted"`
}

// CheckPgBackupPreflight inspects active ACCESS EXCLUSIVE locks and long-running queries.
func CheckPgBackupPreflight(ctx context.Context, cfg livedb.ConnectionConfig, targetDB string) (*PreflightReport, error) {
	qCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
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

	rep := &PreflightReport{
		Locks:     make([]PreflightLockInfo, 0),
		CheckedAt: time.Now().UTC().Format(time.RFC3339),
	}

	if rows, err := db.QueryContext(qCtx, `
		SELECT
			a.pid,
			COALESCE(a.usename, ''),
			l.mode,
			COALESCE(l.relation::regclass::text, ''),
			GREATEST(0, EXTRACT(EPOCH FROM (now() - a.xact_start))::bigint) AS dur_sec,
			COALESCE(a.state, ''),
			COALESCE(left(a.query, 140), '')
		FROM pg_locks l
		JOIN pg_stat_activity a ON a.pid = l.pid
		WHERE a.pid <> pg_backend_pid()
		  AND l.mode IN ('AccessExclusiveLock', 'ShareUpdateExclusiveLock', 'ExclusiveLock')
		ORDER BY dur_sec DESC
		LIMIT 20;
	`); err == nil {
		for rows.Next() {
			var li PreflightLockInfo
			if rows.Scan(&li.PID, &li.Username, &li.Mode, &li.Relation, &li.DurationSec, &li.State, &li.Query) == nil {
				rep.Locks = append(rep.Locks, li)
				if li.Mode == "AccessExclusiveLock" {
					rep.BlockingLockCount++
				}
			}
		}
		rows.Close()
	}

	_ = db.QueryRowContext(qCtx, `
		SELECT COUNT(*)::int
		FROM pg_stat_activity
		WHERE pid <> pg_backend_pid()
		  AND state = 'active'
		  AND now() - query_start > interval '60 seconds';
	`).Scan(&rep.LongQueryCount)

	rep.HasBlockingLocks = rep.BlockingLockCount > 0
	if rep.HasBlockingLocks {
		rep.Recommendation = fmt.Sprintf("%d ACCESS EXCLUSIVE lock(s) active — consider setting --lock-wait-timeout=15000", rep.BlockingLockCount)
	} else if rep.LongQueryCount > 0 {
		rep.Recommendation = fmt.Sprintf("%d long-running query (>60s) active; pg_dump snapshot may wait briefly", rep.LongQueryCount)
	} else {
		rep.Recommendation = "No blocking DDL locks detected — safe to run pg_dump."
	}
	return rep, nil
}

// ScanBackupDirectory lists backup archives, SQL scripts, encrypted files, and backup directories.
func ScanBackupDirectory(dirPath string) ([]BackupFileEntry, error) {
	clean := filepath.Clean(strings.TrimSpace(dirPath))
	if clean == "" || clean == "." {
		return nil, fmt.Errorf("directory path is required")
	}
	entries, err := os.ReadDir(clean)
	if err != nil {
		return nil, err
	}

	nameSet := make(map[string]bool, len(entries))
	for _, e := range entries {
		nameSet[e.Name()] = true
	}

	var out []BackupFileEntry
	for _, e := range entries {
		name := e.Name()
		if strings.HasSuffix(name, ".sha256") || strings.HasPrefix(name, ".") {
			continue
		}
		full := filepath.Join(clean, name)
		info, iErr := e.Info()
		if iErr != nil {
			continue
		}

		kind := "other"
		isEnc := false
		size := info.Size()
		if e.IsDir() {
			kind = "dir"
			var dSize int64
			_ = filepath.WalkDir(full, func(_ string, d os.DirEntry, wErr error) error {
				if wErr == nil && !d.IsDir() {
					if fi, fErr := d.Info(); fErr == nil {
						dSize += fi.Size()
					}
				}
				return nil
			})
			size = dSize
		} else {
			lower := strings.ToLower(name)
			switch {
			case strings.HasSuffix(lower, ".enc"):
				kind = "enc"
				isEnc = true
			case strings.HasSuffix(lower, ".dump"):
				kind = "dump"
			case strings.HasSuffix(lower, ".tar") || strings.HasSuffix(lower, ".tar.gz") || strings.HasSuffix(lower, ".tar.zst"):
				kind = "tar"
			case strings.HasSuffix(lower, ".sql") || strings.HasSuffix(lower, ".sql.gz") || strings.HasSuffix(lower, ".sql.zst"):
				kind = "sql"
			}
		}

		out = append(out, BackupFileEntry{
			Name:        name,
			Path:        full,
			Kind:        kind,
			SizeBytes:   size,
			ModTime:     info.ModTime().UTC().Format(time.RFC3339),
			HasSha256:   nameSet[name+".sha256"],
			IsEncrypted: isEnc,
		})
	}

	sort.Slice(out, func(i, j int) bool {
		return out[i].ModTime > out[j].ModTime
	})
	return out, nil
}

// SendBackupWebhook posts a job summary payload to Slack, Discord, Teams, or generic HTTP webhook.
func SendBackupWebhook(ctx context.Context, webhookURL string, title string, details string) error {
	u := strings.TrimSpace(webhookURL)
	if u == "" {
		return fmt.Errorf("webhook URL is required")
	}
	payload := map[string]interface{}{
		"text":    fmt.Sprintf("*%s*\n%s", title, details),
		"content": fmt.Sprintf("**%s**\n%s", title, details),
		"title":   title,
		"details": details,
		"source":  "PlanIQ Backup & Restore Studio",
		"sentAt":  time.Now().UTC().Format(time.RFC3339),
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	qCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(qCtx, http.MethodPost, u, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("webhook returned HTTP %d", resp.StatusCode)
	}
	return nil
}
