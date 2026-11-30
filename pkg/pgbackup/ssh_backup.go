package pgbackup

import (
	"bufio"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/imrulhasan273/PlanIQ/pkg/configdb"
	"github.com/imrulhasan273/PlanIQ/pkg/livedb"
	"golang.org/x/crypto/ssh"
)

func buildRemoteBackupEnv(cfg livedb.ConnectionConfig) string {
	if cfg.Password == "" {
		return ""
	}
	return "PGPASSWORD=" + shellSingleQuote(cfg.Password) + " "
}

// StartRemoteSSHLogicalBackup executes pg_dump / pg_dumpall locally on the VPS over the active SSH tunnel
// and streams the backup directly to req.OutputPath on the local machine.
func StartRemoteSSHLogicalBackup(
	ctx context.Context,
	sshClientAny interface{},
	remoteHost string,
	remotePort string,
	cfg livedb.ConnectionConfig,
	req LogicalBackupRequest,
	estBytes int64,
	onLog func(BackupLogEvent),
	onStatus func(BackupStatusEvent),
	onProgress func(BackupProgressEvent),
) (string, error) {
	sshClient, ok := sshClientAny.(*ssh.Client)
	if !ok || sshClient == nil {
		return "", fmt.Errorf("Execute on Remote via SSH requires an active SSH-tunneled connection")
	}
	isRemoteVpsDest := strings.EqualFold(strings.TrimSpace(req.PathLocation), "remote_vps")
	if !isRemoteVpsDest && (req.Format == "directory" || req.Mode == "multi_db") {
		return "", fmt.Errorf("Remote SSH logical backup streaming to Mac supports single-file formats (custom/tar/plain) and cluster modes; switch Path Target to Remote VPS for directory format")
	}
	if isRemoteVpsDest && req.Mode == "multi_db" {
		return "", fmt.Errorf("Remote VPS direct path supports single-DB (full/schema/table/tablespace) and cluster modes; use Local Mac for Multi-DB manifest batch")
	}
	outPath := strings.TrimSpace(req.OutputPath)
	if outPath == "" {
		return "", fmt.Errorf("please specify an output path before starting backup")
	}
	if !isRemoteVpsDest {
		if err := os.MkdirAll(filepath.Dir(outPath), 0755); err != nil {
			return "", fmt.Errorf("create local output directory: %w", err)
		}
	}

	jobID := fmt.Sprintf("pgjob_%d", time.Now().UnixNano())
	startedAt := time.Now()
	dbLabel := req.Database
	if strings.HasPrefix(req.Mode, "cluster_") {
		dbLabel = "cluster"
	} else if strings.TrimSpace(dbLabel) == "" {
		dbLabel = cfg.Database
	}

	emitProgress := func(pct float64) {
		if onProgress != nil {
			onProgress(BackupProgressEvent{
				JobID:          jobID,
				Percent:        pct,
				EstimatedBytes: estBytes,
				ElapsedMs:      time.Since(startedAt).Milliseconds(),
			})
		}
	}
	emitProgress(5)

	go func() {
		emitLog := func(line string) {
			if onLog != nil {
				onLog(BackupLogEvent{
					JobID:     jobID,
					Stream:    "info",
					Line:      line,
					Timestamp: time.Now().UTC().Format(time.RFC3339),
				})
			}
		}
		if onStatus != nil {
			onStatus(BackupStatusEvent{
				JobID:      jobID,
				Operation:  "backup",
				Mode:       "remote_ssh",
				Status:     "running",
				OutputPath: outPath,
			})
		}
		finishErr := func(code int, msg string) {
			emitLog(fmt.Sprintf("Job %s failed: %s", jobID, msg))
			if store, sErr := configdb.GetDB(); sErr == nil {
				_ = store.SaveBackupJob(configdb.PgBackupJobRecord{
					ID:             jobID,
					StartedAt:      startedAt.UTC().Format(time.RFC3339),
					FinishedAt:     time.Now().UTC().Format(time.RFC3339),
					DurationMs:     time.Since(startedAt).Milliseconds(),
					Engine:         "postgresql",
					Server:         cfg.Server,
					DatabaseName:   dbLabel,
					Operation:      "backup",
					Mode:           "remote_ssh",
					Format:         req.Format,
					OutputPath:     outPath,
					Status:         "failed",
					ExitCode:       code,
					CommandPreview: fmt.Sprintf("[Remote SSH pg_dump] %s:%s/%s -> %s", remoteHost, remotePort, dbLabel, filepath.Base(outPath)),
					ErrorMessage:   msg,
				})
			}
			if onStatus != nil {
				onStatus(BackupStatusEvent{
					JobID:        jobID,
					Operation:    "backup",
					Mode:         "remote_ssh",
					Status:       "failed",
					ExitCode:     code,
					DurationMs:   time.Since(startedAt).Milliseconds(),
					OutputPath:   outPath,
					ErrorMessage: msg,
				})
			}
		}

		envPrefix := buildRemoteBackupEnv(cfg)
		flags := []string{
			"-h", shellSingleQuote(remoteHost),
			"-p", shellSingleQuote(remotePort),
		}
		if strings.TrimSpace(cfg.Username) != "" {
			flags = append(flags, "-U", shellSingleQuote(cfg.Username))
		}

		var remoteCmd string
		if strings.HasPrefix(req.Mode, "cluster_") {
			switch req.Mode {
			case "cluster_globals":
				flags = append(flags, "--globals-only")
			case "cluster_roles":
				flags = append(flags, "--roles-only")
			case "cluster_tablespaces":
				flags = append(flags, "--tablespaces-only")
			}
			if req.Clean {
				flags = append(flags, "--clean")
			}
			if req.IfExists {
				flags = append(flags, "--if-exists")
			}
			if req.NoOwner {
				flags = append(flags, "--no-owner")
			}
			if req.NoPrivileges {
				flags = append(flags, "--no-privileges")
			}
			if req.NoTablespaces {
				flags = append(flags, "--no-tablespaces")
			}
			if strings.TrimSpace(req.ExtraArgs) != "" {
				flags = append(flags, req.ExtraArgs)
			}
			remoteCmd = fmt.Sprintf("%spg_dumpall %s", envPrefix, strings.Join(flags, " "))
		} else {
			switch req.Format {
			case "directory":
				flags = append(flags, "-Fd")
				if req.ParallelJobs > 1 {
					flags = append(flags, fmt.Sprintf("-j %d", req.ParallelJobs))
				}
			case "tar":
				flags = append(flags, "-Ft")
			case "plain":
				flags = append(flags, "-Fp")
			default:
				flags = append(flags, "-Fc")
			}
			if req.ContentMode == "schema_only" {
				flags = append(flags, "--schema-only")
			} else if req.ContentMode == "data_only" {
				flags = append(flags, "--data-only")
			}
			if req.Clean {
				flags = append(flags, "--clean")
			}
			if req.IfExists {
				flags = append(flags, "--if-exists")
			}
			if req.CreateDB {
				flags = append(flags, "--create")
			}
			if req.NoOwner {
				flags = append(flags, "--no-owner")
			}
			if req.NoPrivileges {
				flags = append(flags, "--no-privileges")
			}
			if req.NoTablespaces {
				flags = append(flags, "--no-tablespaces")
			}
			for _, s := range req.Schemas {
				if strings.TrimSpace(s) != "" {
					flags = append(flags, "-n", shellSingleQuote(strings.TrimSpace(s)))
				}
			}
			for _, t := range req.Tables {
				if strings.TrimSpace(t) != "" {
					flags = append(flags, "-t", shellSingleQuote(strings.TrimSpace(t)))
				}
			}
			if strings.TrimSpace(req.ExtraArgs) != "" {
				flags = append(flags, req.ExtraArgs)
			}
			flags = append(flags, shellSingleQuote(dbLabel))
			remoteCmd = fmt.Sprintf("%spg_dump %s", envPrefix, strings.Join(flags, " "))
		}

		var writtenBytes int64
		if isRemoteVpsDest {
			parentDir := filepath.ToSlash(filepath.Dir(outPath))
			var writeCmd string
			if strings.HasPrefix(req.Mode, "cluster_") {
				writeCmd = fmt.Sprintf("mkdir -p %s && (%s) > %s", shellSingleQuote(parentDir), remoteCmd, shellSingleQuote(outPath))
			} else {
				writeCmd = fmt.Sprintf("mkdir -p %s && %s -f %s", shellSingleQuote(parentDir), remoteCmd, shellSingleQuote(outPath))
			}
			emitLog(fmt.Sprintf("[1/2] Executing directly on VPS (%s:%s/%s) -> %s...", remoteHost, remotePort, dbLabel, outPath))
			if err := runRemoteSSHCmd(sshClient, writeCmd, emitLog); err != nil {
				finishErr(1, err.Error())
				return
			}
			if sess, sErr := sshClient.NewSession(); sErr == nil {
				if szOut, szErr := sess.Output(fmt.Sprintf("(du -sb %s 2>/dev/null | cut -f1) || wc -c < %s", shellSingleQuote(outPath), shellSingleQuote(outPath))); szErr == nil {
					_, _ = fmt.Sscanf(strings.TrimSpace(string(szOut)), "%d", &writtenBytes)
				}
				_ = sess.Close()
			}
			if req.GenerateChecksum && req.Format != "directory" {
				if sess, sErr := sshClient.NewSession(); sErr == nil {
					_ = sess.Run(fmt.Sprintf("sha256sum %s > %s", shellSingleQuote(outPath), shellSingleQuote(outPath+".sha256")))
					_ = sess.Close()
				}
			}
		} else {
			// Compress plain SQL stream on the fly over SSH when output ends with .gz or plain format
			streamGzipped := strings.HasSuffix(strings.ToLower(outPath), ".gz") || req.Format == "plain" || strings.HasPrefix(req.Mode, "cluster_")
			if streamGzipped {
				remoteCmd = fmt.Sprintf("(%s) | gzip -1", remoteCmd)
			}

			emitLog(fmt.Sprintf("[1/2] Executing %s locally on VPS (%s:%s/%s) and streaming to Mac...", func() string {
				if strings.HasPrefix(req.Mode, "cluster_") {
					return "pg_dumpall"
				}
				return "pg_dump"
			}(), remoteHost, remotePort, dbLabel))

			sess, sErr := sshClient.NewSession()
			if sErr != nil {
				finishErr(1, fmt.Sprintf("open SSH session: %v", sErr))
				return
			}
			defer sess.Close()

			stdout, _ := sess.StdoutPipe()
			stderr, _ := sess.StderrPipe()
			if err := sess.Start(remoteCmd); err != nil {
				finishErr(1, fmt.Sprintf("start remote pg_dump: %v", err))
				return
			}

			stderrDone := make(chan struct{})
			go func() {
				sc := bufio.NewScanner(stderr)
				for sc.Scan() {
					emitLog(sc.Text())
				}
				close(stderrDone)
			}()

			outFile, cErr := os.Create(outPath)
			if cErr != nil {
				finishErr(1, fmt.Sprintf("create local file %s: %v", outPath, cErr))
				return
			}

			var copyErr error
			if streamGzipped && !strings.HasSuffix(strings.ToLower(outPath), ".gz") {
				// Decompress stream locally so .sql file is plain SQL on disk
				gzReader, gErr := gzip.NewReader(stdout)
				if gErr != nil {
					_ = outFile.Close()
					finishErr(1, fmt.Sprintf("open gzip stream: %v", gErr))
					return
				}
				writtenBytes, copyErr = io.Copy(outFile, gzReader)
				_ = gzReader.Close()
			} else {
				writtenBytes, copyErr = io.Copy(outFile, stdout)
			}
			_ = outFile.Close()
			<-stderrDone

			if wErr := sess.Wait(); wErr != nil {
				_ = os.Remove(outPath)
				finishErr(1, wErr.Error())
				return
			}
			if copyErr != nil {
				_ = os.Remove(outPath)
				finishErr(1, copyErr.Error())
				return
			}

			if req.GenerateChecksum {
				if f, oErr := os.Open(outPath); oErr == nil {
					h := sha256.New()
					if _, hErr := io.Copy(h, f); hErr == nil {
						sum := hex.EncodeToString(h.Sum(nil))
						_ = os.WriteFile(outPath+".sha256", []byte(fmt.Sprintf("%s  %s\n", sum, filepath.Base(outPath))), 0644)
					}
					_ = f.Close()
				}
			}
		}

		emitProgress(100)
		emitLog(fmt.Sprintf("[2/2] Remote SSH backup completed: %s (%.1f KB)", outPath, float64(writtenBytes)/1024.0))

		if store, sErr := configdb.GetDB(); sErr == nil {
			_ = store.SaveBackupJob(configdb.PgBackupJobRecord{
				ID:             jobID,
				StartedAt:      startedAt.UTC().Format(time.RFC3339),
				FinishedAt:     time.Now().UTC().Format(time.RFC3339),
				DurationMs:     time.Since(startedAt).Milliseconds(),
				Engine:         "postgresql",
				Server:         cfg.Server,
				DatabaseName:   dbLabel,
				Operation:      "backup",
				Mode:           "remote_ssh",
				Format:         req.Format,
				OutputPath:     outPath,
				SizeBytes:      writtenBytes,
				Status:         "succeeded",
				ExitCode:       0,
				CommandPreview: fmt.Sprintf("[Remote SSH pg_dump] %s:%s/%s -> %s", remoteHost, remotePort, dbLabel, filepath.Base(outPath)),
			})
		}
		if onStatus != nil {
			onStatus(BackupStatusEvent{
				JobID:      jobID,
				Operation:  "backup",
				Mode:       "remote_ssh",
				Status:     "succeeded",
				ExitCode:   0,
				DurationMs: time.Since(startedAt).Milliseconds(),
				OutputPath: outPath,
				SizeBytes:  writtenBytes,
			})
		}
	}()

	return jobID, nil
}

// StartRemoteSSHPhysicalBackup executes pg_basebackup, pg_combinebackup, or pg_verifybackup directly on the VPS via SSH.
func StartRemoteSSHPhysicalBackup(
	ctx context.Context,
	sshClientAny interface{},
	remoteHost string,
	remotePort string,
	cfg livedb.ConnectionConfig,
	req PhysicalBackupRequest,
	onLog func(BackupLogEvent),
	onStatus func(BackupStatusEvent),
	onProgress func(BackupProgressEvent),
) (string, error) {
	sshClient, ok := sshClientAny.(*ssh.Client)
	if !ok || sshClient == nil {
		return "", fmt.Errorf("Remote VPS physical backup requires an active SSH-tunneled connection")
	}
	targetOut := strings.TrimSpace(req.OutputDir)
	if req.Operation == "verify" {
		targetOut = strings.TrimSpace(req.VerifyBackupDir)
	}
	if targetOut == "" {
		return "", fmt.Errorf("please specify a remote VPS target directory")
	}

	jobID := fmt.Sprintf("pgjob_%d", time.Now().UnixNano())
	startedAt := time.Now()
	op := "backup"
	if req.Operation == "verify" {
		op = "verify"
	} else if req.Operation == "combine" {
		op = "combine"
	}

	if onProgress != nil {
		onProgress(BackupProgressEvent{JobID: jobID, Percent: 5, ElapsedMs: 0})
	}

	go func() {
		emitLog := func(line string) {
			if onLog != nil {
				onLog(BackupLogEvent{
					JobID:     jobID,
					Stream:    "info",
					Line:      line,
					Timestamp: time.Now().UTC().Format(time.RFC3339),
				})
			}
		}
		if onStatus != nil {
			onStatus(BackupStatusEvent{
				JobID:      jobID,
				Operation:  op,
				Mode:       "remote_ssh",
				Status:     "running",
				OutputPath: targetOut,
			})
		}
		finishErr := func(code int, msg string) {
			emitLog(fmt.Sprintf("Job %s failed: %s", jobID, msg))
			if store, sErr := configdb.GetDB(); sErr == nil {
				_ = store.SaveBackupJob(configdb.PgBackupJobRecord{
					ID:             jobID,
					StartedAt:      startedAt.UTC().Format(time.RFC3339),
					FinishedAt:     time.Now().UTC().Format(time.RFC3339),
					DurationMs:     time.Since(startedAt).Milliseconds(),
					Engine:         "postgresql",
					Server:         cfg.Server,
					DatabaseName:   "cluster",
					Operation:      op,
					Mode:           req.Operation,
					Format:         req.Format,
					OutputPath:     targetOut,
					Status:         "failed",
					ExitCode:       code,
					CommandPreview: fmt.Sprintf("[Remote VPS %s] -> %s", req.Operation, targetOut),
					ErrorMessage:   msg,
				})
			}
			if onStatus != nil {
				onStatus(BackupStatusEvent{
					JobID:        jobID,
					Operation:    op,
					Mode:         "remote_ssh",
					Status:       "failed",
					ExitCode:     code,
					DurationMs:   time.Since(startedAt).Milliseconds(),
					OutputPath:   targetOut,
					ErrorMessage: msg,
				})
			}
		}

		envPrefix := buildRemoteBackupEnv(cfg)
		var remoteCmd string
		switch req.Operation {
		case "verify":
			flags := []string{}
			if req.VerifyNoParseWals {
				flags = append(flags, "--no-parse-wal")
			}
			flags = append(flags, shellSingleQuote(targetOut))
			remoteCmd = fmt.Sprintf("pg_verifybackup %s", strings.Join(flags, " "))
		case "combine":
			if len(req.CombineSourceDirs) < 2 {
				finishErr(1, "pg_combinebackup requires at least 2 backup directories")
				return
			}
			flags := []string{"-o", shellSingleQuote(targetOut)}
			for _, d := range req.CombineSourceDirs {
				if strings.TrimSpace(d) != "" {
					flags = append(flags, shellSingleQuote(strings.TrimSpace(d)))
				}
			}
			remoteCmd = fmt.Sprintf("pg_combinebackup %s", strings.Join(flags, " "))
		default:
			flags := []string{
				"-h", shellSingleQuote(remoteHost),
				"-p", shellSingleQuote(remotePort),
			}
			if strings.TrimSpace(cfg.Username) != "" {
				flags = append(flags, "-U", shellSingleQuote(cfg.Username))
			}
			flags = append(flags, "-D", shellSingleQuote(targetOut))
			if req.Format == "tar" {
				flags = append(flags, "-Ft")
			} else {
				flags = append(flags, "-Fp")
			}
			switch req.WalMethod {
			case "fetch":
				flags = append(flags, "-X", "fetch")
			case "none":
				flags = append(flags, "-X", "none")
			default:
				flags = append(flags, "-X", "stream")
			}
			if req.Checkpoint == "spread" {
				flags = append(flags, "-c", "spread")
			} else {
				flags = append(flags, "-c", "fast")
			}
			if strings.TrimSpace(req.MaxRate) != "" {
				flags = append(flags, "-r", shellSingleQuote(strings.TrimSpace(req.MaxRate)))
			}
			if req.ManifestChecksums != "" {
				flags = append(flags, "--manifest-checksums="+shellSingleQuote(req.ManifestChecksums))
			}
			if req.Operation == "incremental" && strings.TrimSpace(req.IncrementalManifestPath) != "" {
				flags = append(flags, "--incremental="+shellSingleQuote(strings.TrimSpace(req.IncrementalManifestPath)))
			}
			for _, tm := range req.TablespaceMappings {
				if strings.TrimSpace(tm.OldDir) != "" && strings.TrimSpace(tm.NewDir) != "" {
					flags = append(flags, "-T", shellSingleQuote(strings.TrimSpace(tm.OldDir)+"="+strings.TrimSpace(tm.NewDir)))
				}
			}
			remoteCmd = fmt.Sprintf("mkdir -p %s && %spg_basebackup %s", shellSingleQuote(filepath.ToSlash(filepath.Dir(targetOut))), envPrefix, strings.Join(flags, " "))
		}

		emitLog(fmt.Sprintf("[1/2] Executing physical %s directly on VPS -> %s...", req.Operation, targetOut))
		if err := runRemoteSSHCmd(sshClient, remoteCmd, emitLog); err != nil {
			finishErr(1, err.Error())
			return
		}

		var sizeBytes int64
		if sess, sErr := sshClient.NewSession(); sErr == nil {
			if szOut, szErr := sess.Output(fmt.Sprintf("du -sb %s 2>/dev/null | cut -f1", shellSingleQuote(targetOut))); szErr == nil {
				_, _ = fmt.Sscanf(strings.TrimSpace(string(szOut)), "%d", &sizeBytes)
			}
			_ = sess.Close()
		}

		if onProgress != nil {
			onProgress(BackupProgressEvent{JobID: jobID, Percent: 100, ElapsedMs: time.Since(startedAt).Milliseconds()})
		}
		emitLog(fmt.Sprintf("[2/2] Remote VPS physical %s completed (%s).", req.Operation, targetOut))

		if store, sErr := configdb.GetDB(); sErr == nil {
			_ = store.SaveBackupJob(configdb.PgBackupJobRecord{
				ID:             jobID,
				StartedAt:      startedAt.UTC().Format(time.RFC3339),
				FinishedAt:     time.Now().UTC().Format(time.RFC3339),
				DurationMs:     time.Since(startedAt).Milliseconds(),
				Engine:         "postgresql",
				Server:         cfg.Server,
				DatabaseName:   "cluster",
				Operation:      op,
				Mode:           req.Operation,
				Format:         req.Format,
				OutputPath:     targetOut,
				SizeBytes:      sizeBytes,
				Status:         "succeeded",
				ExitCode:       0,
				CommandPreview: fmt.Sprintf("[Remote VPS %s] -> %s", req.Operation, targetOut),
			})
		}
		if onStatus != nil {
			onStatus(BackupStatusEvent{
				JobID:      jobID,
				Operation:  op,
				Mode:       "remote_ssh",
				Status:     "succeeded",
				ExitCode:   0,
				DurationMs: time.Since(startedAt).Milliseconds(),
				OutputPath: targetOut,
				SizeBytes:  sizeBytes,
			})
		}
	}()

	return jobID, nil
}
