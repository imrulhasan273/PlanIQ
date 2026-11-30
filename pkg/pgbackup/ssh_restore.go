package pgbackup

import (
	"archive/tar"
	"bufio"
	"compress/gzip"
	"context"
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

func shellSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "'\"'\"'") + "'"
}

func buildRemoteRestoreEnv(cfg livedb.ConnectionConfig, req RestoreRequest) string {
	var envParts []string
	if cfg.Password != "" {
		envParts = append(envParts, "PGPASSWORD="+shellSingleQuote(cfg.Password))
	}
	if req.BoostRestore {
		mem := strings.TrimSpace(req.BoostMem)
		if mem == "" {
			mem = "512MB"
		}
		envParts = append(envParts, "PGOPTIONS="+shellSingleQuote(fmt.Sprintf("-c synchronous_commit=off -c maintenance_work_mem=%s", mem)))
	}
	if len(envParts) == 0 {
		return ""
	}
	return strings.Join(envParts, " ") + " "
}

func buildRemotePsqlCmd(
	envPrefix, remoteHost, remotePort string,
	cfg livedb.ConnectionConfig,
	req RestoreRequest,
	targetDB, remoteFile string,
) string {
	flags := []string{
		"-h", shellSingleQuote(remoteHost),
		"-p", shellSingleQuote(remotePort),
	}
	if strings.TrimSpace(cfg.Username) != "" {
		flags = append(flags, "-U", shellSingleQuote(cfg.Username))
	}
	flags = append(flags, "-d", shellSingleQuote(targetDB))
	if req.ExitOnError {
		flags = append(flags, "-v", "ON_ERROR_STOP=1")
	}
	if req.SingleTransaction {
		flags = append(flags, "--single-transaction")
	}
	if strings.TrimSpace(req.ExtraArgs) != "" {
		flags = append(flags, req.ExtraArgs)
	}
	flags = append(flags, "-f", shellSingleQuote(remoteFile))
	return fmt.Sprintf("%spsql %s", envPrefix, strings.Join(flags, " "))
}

func buildRemotePgRestoreCmd(
	envPrefix, remoteHost, remotePort string,
	cfg livedb.ConnectionConfig,
	req RestoreRequest,
	targetDB, remotePath string,
) string {
	flags := []string{
		"-h", shellSingleQuote(remoteHost),
		"-p", shellSingleQuote(remotePort),
	}
	if strings.TrimSpace(cfg.Username) != "" {
		flags = append(flags, "-U", shellSingleQuote(cfg.Username))
	}
	if req.CreateDB {
		flags = append(flags, "--create", "-d", "postgres")
	} else {
		flags = append(flags, "-d", shellSingleQuote(targetDB))
	}
	if req.ParallelJobs > 1 {
		flags = append(flags, fmt.Sprintf("-j %d", req.ParallelJobs))
	}
	if req.Clean {
		flags = append(flags, "--clean")
	}
	if req.IfExists {
		flags = append(flags, "--if-exists")
	}
	if req.SingleTransaction && req.ParallelJobs <= 1 {
		flags = append(flags, "--single-transaction")
	}
	if req.ExitOnError {
		flags = append(flags, "--exit-on-error")
	}
	if req.NoOwner {
		flags = append(flags, "--no-owner")
	}
	if role := strings.TrimSpace(req.RestoreRole); role != "" {
		flags = append(flags, "--role="+shellSingleQuote(role))
	}
	if req.NoPrivileges {
		flags = append(flags, "--no-privileges")
	}
	if req.NoTablespaces {
		flags = append(flags, "--no-tablespaces")
	}
	if req.ContentMode == "schema_only" {
		flags = append(flags, "--schema-only")
	} else if req.ContentMode == "data_only" {
		flags = append(flags, "--data-only")
	}
	if strings.TrimSpace(req.ExtraArgs) != "" {
		flags = append(flags, req.ExtraArgs)
	}
	flags = append(flags, shellSingleQuote(remotePath))
	return fmt.Sprintf("%spg_restore %s", envPrefix, strings.Join(flags, " "))
}

func buildRemoteAnalyzeCmd(envPrefix, remoteHost, remotePort string, cfg livedb.ConnectionConfig, targetDB string) string {
	userFlag := ""
	if strings.TrimSpace(cfg.Username) != "" {
		userFlag = "-U " + shellSingleQuote(cfg.Username) + " "
	}
	return fmt.Sprintf("%spsql -h %s -p %s %s-d %s -c %s",
		envPrefix, shellSingleQuote(remoteHost), shellSingleQuote(remotePort),
		userFlag, shellSingleQuote(targetDB), shellSingleQuote("ANALYZE VERBOSE;"))
}

func uploadFileOverSSH(sshClient *ssh.Client, localPath, remotePath string) error {
	srcFile, err := os.Open(localPath)
	if err != nil {
		return err
	}
	defer srcFile.Close()

	sess, err := sshClient.NewSession()
	if err != nil {
		return fmt.Errorf("open SSH upload session: %w", err)
	}
	defer sess.Close()

	stdin, err := sess.StdinPipe()
	if err != nil {
		return fmt.Errorf("open SSH upload pipe: %w", err)
	}
	remoteGz := remotePath + ".gz"
	uploadCmd := fmt.Sprintf("cat > %s && gunzip -f %s", shellSingleQuote(remoteGz), shellSingleQuote(remoteGz))
	if err := sess.Start(uploadCmd); err != nil {
		return fmt.Errorf("start remote upload: %w", err)
	}

	gzWriter := gzip.NewWriter(stdin)
	if _, err := io.Copy(gzWriter, srcFile); err != nil {
		_ = gzWriter.Close()
		_ = stdin.Close()
		return fmt.Errorf("stream backup over SSH: %w", err)
	}
	_ = gzWriter.Close()
	_ = stdin.Close()
	if err := sess.Wait(); err != nil {
		return fmt.Errorf("remote gunzip failed: %w", err)
	}
	return nil
}

func uploadDirOverSSH(sshClient *ssh.Client, localDir, remoteDir string) error {
	sess, err := sshClient.NewSession()
	if err != nil {
		return fmt.Errorf("open SSH upload session: %w", err)
	}
	defer sess.Close()

	stdin, err := sess.StdinPipe()
	if err != nil {
		return fmt.Errorf("open SSH upload pipe: %w", err)
	}
	uploadCmd := fmt.Sprintf("mkdir -p %s && tar -xzf - -C %s", shellSingleQuote(remoteDir), shellSingleQuote(remoteDir))
	if err := sess.Start(uploadCmd); err != nil {
		return fmt.Errorf("start remote dir upload: %w", err)
	}

	gzWriter := gzip.NewWriter(stdin)
	tw := tar.NewWriter(gzWriter)
	walkErr := filepath.Walk(localDir, func(path string, info os.FileInfo, wErr error) error {
		if wErr != nil {
			return wErr
		}
		rel, rErr := filepath.Rel(localDir, path)
		if rErr != nil || rel == "." {
			return rErr
		}
		hdr, hErr := tar.FileInfoHeader(info, "")
		if hErr != nil {
			return hErr
		}
		hdr.Name = filepath.ToSlash(rel)
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		if info.IsDir() {
			return nil
		}
		f, oErr := os.Open(path)
		if oErr != nil {
			return oErr
		}
		defer f.Close()
		_, cErr := io.Copy(tw, f)
		return cErr
	})
	_ = tw.Close()
	_ = gzWriter.Close()
	_ = stdin.Close()
	if walkErr != nil {
		return fmt.Errorf("tar stream dir over SSH: %w", walkErr)
	}
	if err := sess.Wait(); err != nil {
		return fmt.Errorf("remote tar extract failed: %w", err)
	}
	return nil
}

func runRemoteSSHCmd(sshClient *ssh.Client, remoteCmd string, emitLog func(string)) error {
	execSess, err := sshClient.NewSession()
	if err != nil {
		return fmt.Errorf("open SSH exec session: %w", err)
	}
	defer execSess.Close()

	stdout, _ := execSess.StdoutPipe()
	stderr, _ := execSess.StderrPipe()
	if err := execSess.Start(remoteCmd); err != nil {
		return fmt.Errorf("start remote restore: %w", err)
	}

	doneCh := make(chan struct{}, 2)
	streamReader := func(r io.Reader) {
		sc := bufio.NewScanner(r)
		sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
		for sc.Scan() {
			emitLog(sc.Text())
		}
		doneCh <- struct{}{}
	}
	go streamReader(stdout)
	go streamReader(stderr)
	<-doneCh
	<-doneCh

	return execSess.Wait()
}

type remoteBatchStep struct {
	label      string
	localPath  string
	isDir      bool
	sizeBytes  int64
	isPlainSQL bool
	isGlobals  bool
	targetDB   string
}

func pathSizeBytes(path string, info os.FileInfo) int64 {
	if !info.IsDir() {
		return info.Size()
	}
	var sum int64
	_ = filepath.Walk(path, func(_ string, fi os.FileInfo, err error) error {
		if err == nil && fi != nil && !fi.IsDir() {
			sum += fi.Size()
		}
		return nil
	})
	return sum
}

// StartRemoteSSHRestore compresses the local backup file (or multi-DB manifest batch), streams it over the active SSH tunnel to /tmp on the VPS,
// executes psql/pg_restore locally inside the VPS (eliminating network round-trips), and cleans up /tmp.
func StartRemoteSSHRestore(
	ctx context.Context,
	sshClientAny interface{},
	remoteHost string,
	remotePort string,
	cfg livedb.ConnectionConfig,
	req RestoreRequest,
	onLog func(BackupLogEvent),
	onStatus func(BackupStatusEvent),
	onProgress func(BackupProgressEvent),
) (string, error) {
	sshClient, ok := sshClientAny.(*ssh.Client)
	if !ok || sshClient == nil {
		return "", fmt.Errorf("Execute on Remote via SSH requires an active SSH-tunneled connection")
	}

	isRemoteVpsSource := strings.EqualFold(strings.TrimSpace(req.PathLocation), "remote_vps")
	var batchSteps []remoteBatchStep
	var totalBytes int64

	if isRemoteVpsSource {
		if req.SourceKind == "multi_db_manifest" {
			return "", fmt.Errorf("Remote VPS path supports .sql, .dump, .tar, and directory backups directly on the VPS; use Local Mac for Multi-DB manifest batch")
		}
		if strings.TrimSpace(req.SourcePath) == "" {
			return "", fmt.Errorf("please specify a backup path on the remote VPS")
		}
	} else if req.SourceKind == "multi_db_manifest" {
		manifest, baseDir, mErr := ParseMultiDbManifest(req.SourcePath)
		if mErr != nil {
			return "", fmt.Errorf("failed to read multi-db manifest: %w", mErr)
		}
		if req.RestoreGlobals && manifest.GlobalsFile != "" {
			gPath := filepath.Join(baseDir, manifest.GlobalsFile)
			if gInfo, gErr := os.Stat(gPath); gErr == nil {
				sz := pathSizeBytes(gPath, gInfo)
				batchSteps = append(batchSteps, remoteBatchStep{
					label:      "Restore Globals",
					localPath:  gPath,
					isDir:      gInfo.IsDir(),
					sizeBytes:  sz,
					isPlainSQL: true,
					isGlobals:  true,
					targetDB:   "postgres",
				})
				totalBytes += sz
			}
		}
		selected := make(map[string]bool)
		for _, db := range req.SelectedDatabases {
			selected[db] = true
		}
		for _, entry := range manifest.Entries {
			if len(selected) > 0 && !selected[entry.Database] {
				continue
			}
			fullPath := filepath.Join(baseDir, entry.OutputPath)
			eInfo, eErr := os.Stat(fullPath)
			if eErr != nil {
				return "", fmt.Errorf("cannot access manifest entry %q (%s): %w", entry.Database, fullPath, eErr)
			}
			sz := pathSizeBytes(fullPath, eInfo)
			batchSteps = append(batchSteps, remoteBatchStep{
				label:      "Restore DB: " + entry.Database,
				localPath:  fullPath,
				isDir:      eInfo.IsDir(),
				sizeBytes:  sz,
				isPlainSQL: entry.Format == "plain",
				targetDB:   entry.Database,
			})
			totalBytes += sz
		}
		if len(batchSteps) == 0 {
			return "", fmt.Errorf("no databases matched in multi-db manifest")
		}
	} else {
		info, err := os.Stat(req.SourcePath)
		if err != nil {
			return "", fmt.Errorf("cannot access backup source %q: %w", req.SourcePath, err)
		}
		if info.IsDir() {
			return "", fmt.Errorf("Remote SSH execution supports single-file backups (.sql, .dump, .tar) or multi-DB manifests; use Execute From Local for standalone directory backups")
		}
		totalBytes = info.Size()
	}

	jobID := fmt.Sprintf("pgjob_%d", time.Now().UnixNano())
	startedAt := time.Now()
	targetDB := strings.TrimSpace(req.TargetDatabase)
	if targetDB == "" {
		targetDB = cfg.Database
	}
	if req.SourceKind == "multi_db_manifest" {
		targetDB = fmt.Sprintf("%d DBs (manifest)", len(batchSteps))
	}

	emitProgress := func(pct float64) {
		if onProgress != nil {
			onProgress(BackupProgressEvent{
				JobID:          jobID,
				Percent:        pct,
				EstimatedBytes: totalBytes,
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
				Operation:  "restore",
				Mode:       "remote_ssh",
				Status:     "running",
				OutputPath: req.SourcePath,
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
					DatabaseName:   targetDB,
					Operation:      "restore",
					Mode:           "remote_ssh",
					Format:         req.SourceKind,
					OutputPath:     req.SourcePath,
					SizeBytes:      totalBytes,
					Status:         "failed",
					ExitCode:       code,
					CommandPreview: fmt.Sprintf("[Remote SSH] %s -> %s:%s/%s", filepath.Base(req.SourcePath), remoteHost, remotePort, targetDB),
					ErrorMessage:   msg,
				})
			}
			if onStatus != nil {
				onStatus(BackupStatusEvent{
					JobID:        jobID,
					Operation:    "restore",
					Mode:         "remote_ssh",
					Status:       "failed",
					ExitCode:     code,
					DurationMs:   time.Since(startedAt).Milliseconds(),
					OutputPath:   req.SourcePath,
					SizeBytes:    totalBytes,
					ErrorMessage: msg,
				})
			}
		}

		envPrefix := buildRemoteRestoreEnv(cfg, req)

		if req.SafetySnapshotBeforeRestore && req.SourceKind != "multi_db_manifest" && targetDB != "" {
			if homeDir, hErr := os.UserHomeDir(); hErr == nil {
				snapDir := filepath.Join(homeDir, "PlanIQ_SafetySnapshots")
				_ = os.MkdirAll(snapDir, 0755)
				snapFile := filepath.Join(snapDir, fmt.Sprintf("%s_pre_restore_%s.dump", targetDB, time.Now().Format("20060102_150405")))
				emitLog(fmt.Sprintf("[0/3] Taking pre-restore PROD safety snapshot of %s -> %s...", targetDB, snapFile))
				userFlag := ""
				if strings.TrimSpace(cfg.Username) != "" {
					userFlag = "-U " + shellSingleQuote(cfg.Username) + " "
				}
				snapCmd := fmt.Sprintf("%spg_dump -h %s -p %s %s-Fc %s",
					buildRemoteBackupEnv(cfg), shellSingleQuote(remoteHost), shellSingleQuote(remotePort), userFlag, shellSingleQuote(targetDB))
				snapSess, sErr := sshClient.NewSession()
				if sErr != nil {
					finishErr(1, fmt.Sprintf("safety snapshot failed: %v", sErr))
					return
				}
				snapOut, _ := snapSess.StdoutPipe()
				if stErr := snapSess.Start(snapCmd); stErr != nil {
					_ = snapSess.Close()
					finishErr(1, fmt.Sprintf("safety snapshot start failed: %v", stErr))
					return
				}
				f, fErr := os.Create(snapFile)
				if fErr != nil {
					_ = snapSess.Close()
					finishErr(1, fmt.Sprintf("create snapshot file failed: %v", fErr))
					return
				}
				snapBytes, cErr := io.Copy(f, snapOut)
				_ = f.Close()
				wErr := snapSess.Wait()
				_ = snapSess.Close()
				if wErr != nil || cErr != nil {
					_ = os.Remove(snapFile)
					finishErr(1, fmt.Sprintf("safety snapshot aborted restore: %v %v", wErr, cErr))
					return
				}
				emitLog(fmt.Sprintf("[0/3] Safety snapshot saved (%.1f KB): %s", float64(snapBytes)/1024.0, snapFile))
			}
		}

		if req.SourceKind == "multi_db_manifest" {
			remoteBatchDir := fmt.Sprintf("/tmp/planiq_batch_%d", startedAt.UnixNano())
			defer func() {
				if sess, sErr := sshClient.NewSession(); sErr == nil {
					_ = sess.Run(fmt.Sprintf("rm -rf %s", shellSingleQuote(remoteBatchDir)))
					_ = sess.Close()
				}
			}()

			if err := runRemoteSSHCmd(sshClient, fmt.Sprintf("mkdir -p %s", shellSingleQuote(remoteBatchDir)), emitLog); err != nil {
				finishErr(1, fmt.Sprintf("create remote staging dir: %v", err))
				return
			}

			nSteps := len(batchSteps)
			for idx, step := range batchSteps {
				stepNum := idx + 1
				baseName := fmt.Sprintf("%02d_%s", stepNum, filepath.Base(step.localPath))
				remoteTarget := remoteBatchDir + "/" + baseName

				emitLog(fmt.Sprintf("[%d/%d] %s — streaming %s to VPS via SSH...", stepNum, nSteps, step.label, filepath.Base(step.localPath)))
				var upErr error
				if step.isDir {
					upErr = uploadDirOverSSH(sshClient, step.localPath, remoteTarget)
				} else {
					upErr = uploadFileOverSSH(sshClient, step.localPath, remoteTarget)
				}
				if upErr != nil {
					finishErr(1, fmt.Sprintf("%s upload failed: %v", step.label, upErr))
					return
				}

				var remoteCmd string
				if step.isGlobals {
					remoteCmd = buildRemotePsqlCmd(buildRemoteRestoreEnv(cfg, RestoreRequest{}), remoteHost, remotePort, cfg, RestoreRequest{}, step.targetDB, remoteTarget)
				} else if step.isPlainSQL {
					remoteCmd = buildRemotePsqlCmd(envPrefix, remoteHost, remotePort, cfg, req, step.targetDB, remoteTarget)
				} else {
					remoteCmd = buildRemotePgRestoreCmd(envPrefix, remoteHost, remotePort, cfg, req, step.targetDB, remoteTarget)
				}

				if !step.isGlobals && req.RunAnalyzeAfter && step.targetDB != "" {
					remoteCmd = remoteCmd + " && " + buildRemoteAnalyzeCmd(envPrefix, remoteHost, remotePort, cfg, step.targetDB)
				}

				emitLog(fmt.Sprintf("[%d/%d] Executing %s locally on VPS (%s:%s/%s)...", stepNum, nSteps, step.label, remoteHost, remotePort, step.targetDB))
				if err := runRemoteSSHCmd(sshClient, remoteCmd, emitLog); err != nil {
					finishErr(1, fmt.Sprintf("%s failed: %v", step.label, err))
					return
				}
				emitProgress(10 + 85*float64(stepNum)/float64(nSteps))
			}
			emitProgress(100)
			emitLog(fmt.Sprintf("[Done] Multi-DB remote batch restore (%d steps) completed & /tmp cleaned up.", nSteps))
		} else if isRemoteVpsSource {
			emitLog(fmt.Sprintf("[1/2] Using backup directly on VPS: %s", req.SourcePath))
			emitProgress(25)

			var remoteCmd string
			if req.SourceKind == "plain_sql" {
				remoteCmd = buildRemotePsqlCmd(envPrefix, remoteHost, remotePort, cfg, req, targetDB, req.SourcePath)
			} else {
				remoteCmd = buildRemotePgRestoreCmd(envPrefix, remoteHost, remotePort, cfg, req, targetDB, req.SourcePath)
			}
			if req.RunAnalyzeAfter && targetDB != "" {
				remoteCmd = remoteCmd + " && " + buildRemoteAnalyzeCmd(envPrefix, remoteHost, remotePort, cfg, targetDB)
			}

			emitLog(fmt.Sprintf("[2/2] Executing locally on VPS (%s:%s/%s)...", remoteHost, remotePort, targetDB))
			if err := runRemoteSSHCmd(sshClient, remoteCmd, emitLog); err != nil {
				finishErr(1, err.Error())
				return
			}
			emitProgress(100)
			emitLog("[Done] Remote VPS restore completed.")
		} else {
			remoteTmp := fmt.Sprintf("/tmp/planiq_restore_%d%s", startedAt.UnixNano(), filepath.Ext(req.SourcePath))
			remoteGz := remoteTmp + ".gz"
			defer func() {
				if sess, sErr := sshClient.NewSession(); sErr == nil {
					_ = sess.Run(fmt.Sprintf("rm -f %s %s", shellSingleQuote(remoteTmp), shellSingleQuote(remoteGz)))
					_ = sess.Close()
				}
			}()

			emitLog(fmt.Sprintf("[1/3] Compressing & streaming %s (%.1f MB) to remote VPS via SSH...", filepath.Base(req.SourcePath), float64(totalBytes)/(1024*1024)))
			if err := uploadFileOverSSH(sshClient, req.SourcePath, remoteTmp); err != nil {
				finishErr(1, err.Error())
				return
			}
			emitLog(fmt.Sprintf("[1/3] Uploaded & extracted to %s on VPS.", remoteTmp))
			emitProgress(35)

			var remoteCmd string
			if req.SourceKind == "plain_sql" {
				remoteCmd = buildRemotePsqlCmd(envPrefix, remoteHost, remotePort, cfg, req, targetDB, remoteTmp)
			} else {
				remoteCmd = buildRemotePgRestoreCmd(envPrefix, remoteHost, remotePort, cfg, req, targetDB, remoteTmp)
			}
			if req.RunAnalyzeAfter && targetDB != "" {
				remoteCmd = remoteCmd + " && " + buildRemoteAnalyzeCmd(envPrefix, remoteHost, remotePort, cfg, targetDB)
			}

			emitLog(fmt.Sprintf("[2/3] Executing locally on VPS (%s:%s/%s)...", remoteHost, remotePort, targetDB))
			if err := runRemoteSSHCmd(sshClient, remoteCmd, emitLog); err != nil {
				finishErr(1, err.Error())
				return
			}
			emitProgress(100)
			emitLog("[3/3] Remote restore completed & /tmp cleaned up.")
		}

		if store, sErr := configdb.GetDB(); sErr == nil {
			_ = store.SaveBackupJob(configdb.PgBackupJobRecord{
				ID:             jobID,
				StartedAt:      startedAt.UTC().Format(time.RFC3339),
				FinishedAt:     time.Now().UTC().Format(time.RFC3339),
				DurationMs:     time.Since(startedAt).Milliseconds(),
				Engine:         "postgresql",
				Server:         cfg.Server,
				DatabaseName:   targetDB,
				Operation:      "restore",
				Mode:           "remote_ssh",
				Format:         req.SourceKind,
				OutputPath:     req.SourcePath,
				SizeBytes:      totalBytes,
				Status:         "succeeded",
				ExitCode:       0,
				CommandPreview: fmt.Sprintf("[Remote SSH] %s -> %s:%s/%s", filepath.Base(req.SourcePath), remoteHost, remotePort, targetDB),
			})
		}
		if onStatus != nil {
			onStatus(BackupStatusEvent{
				JobID:      jobID,
				Operation:  "restore",
				Mode:       "remote_ssh",
				Status:     "succeeded",
				ExitCode:   0,
				DurationMs: time.Since(startedAt).Milliseconds(),
				OutputPath: req.SourcePath,
				SizeBytes:  totalBytes,
			})
		}
	}()

	return jobID, nil
}
