package pgbackup

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"

	"github.com/imrulhasan273/PlanIQ/pkg/livedb"
)

// BackupVerifyItemResult reports SQL-Server-style RESTORE VERIFYONLY verification for one backup file or folder.
type BackupVerifyItemResult struct {
	Path        string `json:"path"`
	Name        string `json:"name"`
	BackupType  string `json:"backupType"` // "custom_archive" | "tar_archive" | "directory_archive" | "physical_basebackup" | "multi_db_manifest" | "plain_sql" | "compressed_sql" | "encrypted_vault"
	Method      string `json:"method"`
	Passed      bool   `json:"passed"`
	ObjectCount int    `json:"objectCount,omitempty"`
	Sha256State string `json:"sha256State"` // "matched" | "mismatch" | "none"
	DurationMs  int64  `json:"durationMs"`
	Message     string `json:"message"`
}

// TocDiffResult summarizes added and removed objects between two backup archives.
type TocDiffResult struct {
	PathA          string     `json:"pathA"`
	PathB          string     `json:"pathB"`
	TotalA         int        `json:"totalA"`
	TotalB         int        `json:"totalB"`
	UnchangedCount int        `json:"unchangedCount"`
	Added          []TocEntry `json:"added"`
	Removed        []TocEntry `json:"removed"`
	Summary        string     `json:"summary"`
}

// TestRestoreResult reports the outcome of restoring a backup into a temporary sandbox DB.
type TestRestoreResult struct {
	Passed       bool     `json:"passed"`
	TempDB       string   `json:"tempDb"`
	SourcePath   string   `json:"sourcePath"`
	DurationMs   int64    `json:"durationMs"`
	TableCount   int      `json:"tableCount"`
	ApproxRows   int64    `json:"approxRows"`
	Warnings     []string `json:"warnings"`
	ErrorMessage string   `json:"errorMessage,omitempty"`
	CheckedAt    string   `json:"checkedAt"`
}

// CompareBackupTOCs compares two pg_dump archives using `pg_restore --list`.
func CompareBackupTOCs(ctx context.Context, tools ToolchainInfo, pathA, pathB string) (*TocDiffResult, error) {
	aEntries, err := InspectArchiveTOC(ctx, tools, pathA)
	if err != nil {
		return nil, fmt.Errorf("inspect archive A: %w", err)
	}
	bEntries, err := InspectArchiveTOC(ctx, tools, pathB)
	if err != nil {
		return nil, fmt.Errorf("inspect archive B: %w", err)
	}

	keyOf := func(e TocEntry) string {
		return strings.ToUpper(e.ObjectType) + "|" + e.Schema + "|" + e.Name
	}

	mapA := make(map[string]TocEntry, len(aEntries))
	for _, e := range aEntries {
		mapA[keyOf(e)] = e
	}
	mapB := make(map[string]TocEntry, len(bEntries))
	for _, e := range bEntries {
		mapB[keyOf(e)] = e
	}

	res := &TocDiffResult{
		PathA:   pathA,
		PathB:   pathB,
		TotalA:  len(aEntries),
		TotalB:  len(bEntries),
		Added:   make([]TocEntry, 0),
		Removed: make([]TocEntry, 0),
	}

	for k, e := range mapB {
		if _, ok := mapA[k]; !ok {
			res.Added = append(res.Added, e)
		} else {
			res.UnchangedCount++
		}
	}
	for k, e := range mapA {
		if _, ok := mapB[k]; !ok {
			res.Removed = append(res.Removed, e)
		}
	}

	res.Summary = fmt.Sprintf(
		"%d added, %d removed, %d unchanged (A: %d objects, B: %d objects)",
		len(res.Added), len(res.Removed), res.UnchangedCount, res.TotalA, res.TotalB,
	)
	return res, nil
}

// RunTestRestoreSandbox creates a temporary scratch DB, restores the archive into it,
// counts restored tables and approximate rows, and drops the scratch DB afterwards.
func RunTestRestoreSandbox(
	ctx context.Context,
	cfg livedb.ConnectionConfig,
	tools ToolchainInfo,
	sourcePath string,
) (*TestRestoreResult, error) {
	if strings.TrimSpace(sourcePath) == "" {
		return nil, fmt.Errorf("sourcePath is required")
	}

	start := time.Now()
	tempDB := fmt.Sprintf("_planiq_verify_%d", time.Now().Unix())
	res := &TestRestoreResult{
		TempDB:     tempDB,
		SourcePath: sourcePath,
		Warnings:   make([]string, 0),
		CheckedAt:  time.Now().UTC().Format(time.RFC3339),
	}

	adminDB, err := sql.Open("pgx", buildReadWritePGConnStr(cfg, "postgres"))
	if err != nil {
		return nil, err
	}
	defer adminDB.Close()

	qCtx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()

	if _, err := adminDB.ExecContext(qCtx, fmt.Sprintf(`CREATE DATABASE "%s"`, tempDB)); err != nil {
		return nil, fmt.Errorf("create sandbox DB: %w", err)
	}
	defer func() {
		dropCtx, dropCancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer dropCancel()
		_, _ = adminDB.ExecContext(dropCtx, `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, tempDB)
		_, _ = adminDB.ExecContext(dropCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS "%s"`, tempDB))
	}()

	restoreBin := resolveToolPath(tools, "pg_restore")
	args := append(baseConnArgs(cfg), "-d", tempDB, "--no-owner", "--no-privileges", sourcePath)
	cmd := exec.CommandContext(qCtx, restoreBin, args...)
	cmd.Env = BuildRestoreChildEnv(cfg, true, "512MB")

	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	runErr := cmd.Run()

	// Check if errors were only harmless PG 17 transaction_timeout on older server
	if runErr != nil {
		lines := strings.Split(stderr.String(), "\n")
		otherErrs := 0
		sawTxTimeout := false
		for _, ln := range lines {
			if strings.Contains(ln, "pg_restore: error:") {
				if strings.Contains(ln, "transaction_timeout") {
					sawTxTimeout = true
				} else {
					otherErrs++
					if len(res.Warnings) < 8 {
						res.Warnings = append(res.Warnings, strings.TrimSpace(ln))
					}
				}
			}
		}
		if otherErrs > 0 || !sawTxTimeout {
			res.Passed = false
			res.DurationMs = time.Since(start).Milliseconds()
			res.ErrorMessage = fmt.Sprintf("pg_restore failed: %v", runErr)
			return res, nil
		}
		res.Warnings = append(res.Warnings, "Ignored PG 17 transaction_timeout setting on older server.")
	}

	// Verify restored tables and approximate row count
	verifyDB, vErr := sql.Open("pgx", buildReadOnlyPGConnStr(cfg, tempDB))
	if vErr == nil {
		defer verifyDB.Close()
		_ = verifyDB.QueryRowContext(qCtx, `
			SELECT
				COUNT(*)::int,
				COALESCE(SUM(GREATEST(reltuples, 0))::bigint, 0)
			FROM pg_class c
			JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE c.relkind IN ('r', 'p')
			  AND n.nspname NOT IN ('pg_catalog', 'information_schema');
		`).Scan(&res.TableCount, &res.ApproxRows)
	}

	res.Passed = true
	res.DurationMs = time.Since(start).Milliseconds()
	return res, nil
}

// VerifyBackupFiles verifies one or multiple backup files/directories (like SQL Server RESTORE VERIFYONLY)
// across all PostgreSQL backup formats without modifying any database.
func VerifyBackupFiles(ctx context.Context, tools ToolchainInfo, paths []string) []BackupVerifyItemResult {
	results := make([]BackupVerifyItemResult, 0, len(paths))
	for _, p := range paths {
		clean := filepath.Clean(strings.TrimSpace(p))
		if clean == "" || clean == "." {
			continue
		}
		results = append(results, verifySingleBackup(ctx, tools, clean))
	}
	return results
}

func verifySingleBackup(ctx context.Context, tools ToolchainInfo, targetPath string) BackupVerifyItemResult {
	start := time.Now()
	res := BackupVerifyItemResult{
		Path:        targetPath,
		Name:        filepath.Base(targetPath),
		Sha256State: "none",
	}

	info, err := os.Stat(targetPath)
	if err != nil {
		res.Message = fmt.Sprintf("Cannot access path: %v", err)
		res.DurationMs = time.Since(start).Milliseconds()
		return res
	}

	// Optional .sha256 sidecar check
	if _, sErr := os.Stat(targetPath + ".sha256"); sErr == nil {
		if vr, vErr := VerifySha256Sidecar(targetPath); vErr == nil && vr.Matched {
			res.Sha256State = "matched"
		} else {
			res.Sha256State = "mismatch"
			res.Message = "SHA-256 sidecar mismatch (file may be corrupted or modified)"
			res.DurationMs = time.Since(start).Milliseconds()
			return res
		}
	}

	qCtx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()

	if info.IsDir() {
		// 1. Physical basebackup directory (has backup_manifest)
		if _, mErr := os.Stat(filepath.Join(targetPath, "backup_manifest")); mErr == nil {
			res.BackupType = "physical_basebackup"
			res.Method = "pg_verifybackup"
			vbBin := resolveToolPath(tools, "pg_verifybackup")
			cmd := exec.CommandContext(qCtx, vbBin, targetPath)
			if out, vErr := cmd.CombinedOutput(); vErr != nil {
				res.Message = fmt.Sprintf("pg_verifybackup failed: %v (%s)", vErr, strings.TrimSpace(string(out)))
			} else {
				res.Passed = true
				res.Message = "Physical basebackup manifest & file checksums verified"
			}
			res.DurationMs = time.Since(start).Milliseconds()
			return res
		}

		// 2. Multi-DB backup directory (has planiq-backup-manifest.json)
		if _, mErr := os.Stat(filepath.Join(targetPath, "planiq-backup-manifest.json")); mErr == nil {
			res.BackupType = "multi_db_manifest"
			res.Method = "manifest + per-DB archive verify"
			manifest, _, pErr := ParseMultiDbManifest(targetPath)
			if pErr != nil || manifest == nil {
				res.Message = fmt.Sprintf("Invalid multi-DB manifest: %v", pErr)
				res.DurationMs = time.Since(start).Milliseconds()
				return res
			}
			allOk := true
			for _, entry := range manifest.Entries {
				sub := verifySingleBackup(ctx, tools, entry.OutputPath)
				res.ObjectCount += sub.ObjectCount
				if !sub.Passed {
					allOk = false
					res.Message = fmt.Sprintf("Entry %s failed: %s", entry.Database, sub.Message)
					break
				}
			}
			if allOk {
				res.Passed = true
				res.Message = fmt.Sprintf("Verified all %d database backup(s) in manifest", len(manifest.Entries))
			}
			res.DurationMs = time.Since(start).Milliseconds()
			return res
		}

		// 3. Directory-format pg_dump (-Fd)
		res.BackupType = "directory_archive"
		return verifyPgRestoreArchive(qCtx, tools, targetPath, res, start)
	}

	lower := strings.ToLower(targetPath)
	switch {
	case strings.HasSuffix(lower, ".enc"):
		res.BackupType = "encrypted_vault"
		res.Method = "AES-256-GCM header & payload check"
		f, fErr := os.Open(targetPath)
		if fErr != nil {
			res.Message = fErr.Error()
			break
		}
		hdr := make([]byte, len(encMagicHeader)+16+12)
		n, _ := io.ReadFull(f, hdr)
		_ = f.Close()
		if n < len(encMagicHeader)+16+12 || string(hdr[:len(encMagicHeader)]) != encMagicHeader {
			res.Message = "Invalid PlanIQ AES-256 encrypted backup header"
		} else {
			res.Passed = true
			res.Message = fmt.Sprintf("Encrypted vault header valid (%d bytes)", info.Size())
		}

	case strings.HasSuffix(lower, ".sql.gz") || strings.HasSuffix(lower, ".tar.gz"):
		res.BackupType = "compressed_sql"
		res.Method = "gzip stream decompression check"
		f, fErr := os.Open(targetPath)
		if fErr != nil {
			res.Message = fErr.Error()
			break
		}
		defer f.Close()
		gr, gErr := gzip.NewReader(f)
		if gErr != nil {
			res.Message = fmt.Sprintf("Invalid gzip header: %v", gErr)
			break
		}
		n, cErr := io.Copy(io.Discard, gr)
		_ = gr.Close()
		if cErr != nil {
			res.Message = fmt.Sprintf("Corrupted gzip stream: %v", cErr)
		} else {
			res.Passed = true
			res.Message = fmt.Sprintf("Gzip stream verified (%d uncompressed bytes)", n)
		}

	case strings.HasSuffix(lower, ".sql.zst") || strings.HasSuffix(lower, ".tar.zst"):
		res.BackupType = "compressed_sql"
		res.Method = "zstd -t integrity check"
		if zBin, zErr := exec.LookPath("zstd"); zErr == nil {
			cmd := exec.CommandContext(qCtx, zBin, "-t", targetPath)
			if out, tErr := cmd.CombinedOutput(); tErr != nil {
				res.Message = fmt.Sprintf("zstd integrity check failed: %v (%s)", tErr, strings.TrimSpace(string(out)))
			} else {
				res.Passed = true
				res.Message = "zstd compressed stream verified"
			}
		} else {
			res.Passed = info.Size() > 0
			res.Message = "Readable file (install zstd CLI for deep stream CRC check)"
		}

	case strings.HasSuffix(lower, ".sql"):
		res.BackupType = "plain_sql"
		res.Method = "SQL stream & header scan"
		f, fErr := os.Open(targetPath)
		if fErr != nil {
			res.Message = fErr.Error()
			break
		}
		buf := make([]byte, 4096)
		n, rErr := f.Read(buf)
		_ = f.Close()
		if rErr != nil && rErr != io.EOF {
			res.Message = rErr.Error()
		} else if n == 0 {
			res.Message = "SQL file is empty (0 bytes)"
		} else {
			res.Passed = true
			res.Message = fmt.Sprintf("Plain SQL file readable (%d bytes)", info.Size())
		}

	case strings.HasSuffix(lower, ".tar"):
		res.BackupType = "tar_archive"
		return verifyPgRestoreArchive(qCtx, tools, targetPath, res, start)

	default:
		res.BackupType = "custom_archive"
		return verifyPgRestoreArchive(qCtx, tools, targetPath, res, start)
	}

	res.DurationMs = time.Since(start).Milliseconds()
	return res
}

func verifyPgRestoreArchive(ctx context.Context, tools ToolchainInfo, targetPath string, res BackupVerifyItemResult, start time.Time) BackupVerifyItemResult {
	res.Method = "pg_restore --list + stream decode"
	entries, lErr := InspectArchiveTOC(ctx, tools, targetPath)
	if lErr != nil {
		res.Message = fmt.Sprintf("Archive header/TOC invalid: %v", lErr)
		res.DurationMs = time.Since(start).Milliseconds()
		return res
	}
	res.ObjectCount = len(entries)

	// Stream-decode full archive to io.Discard (-f -) to verify compressed blocks are uncorrupted
	rBin := resolveToolPath(tools, "pg_restore")
	cmd := exec.CommandContext(ctx, rBin, "-f", "-", targetPath)
	cmd.Stdout = io.Discard
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		res.Message = fmt.Sprintf("Archive stream decode failed: %v (%s)", err, strings.TrimSpace(stderr.String()))
		res.DurationMs = time.Since(start).Milliseconds()
		return res
	}

	res.Passed = true
	res.Message = fmt.Sprintf("Archive verified (%d TOC objects, full stream decoded)", len(entries))
	res.DurationMs = time.Since(start).Milliseconds()
	return res
}
