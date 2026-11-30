package pgbackup

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/imrulhasan273/PlanIQ/pkg/livedb"
)

// BackupScheduleRule defines an in-app recurring PostgreSQL backup schedule with retention pruning.
type BackupScheduleRule struct {
	ID                string `json:"id"`
	Name              string `json:"name"`
	Database          string `json:"database"`
	Format            string `json:"format"`      // "custom" | "directory" | "plain"
	Compression       string `json:"compression"` // "gzip" | "zstd" | "none"
	OutputDir         string `json:"outputDir"`
	IntervalMinutes   int    `json:"intervalMinutes"` // e.g. 60, 360, 1440
	RetentionDays     int    `json:"retentionDays"`
	OffsiteTarget     string `json:"offsiteTarget,omitempty"`
	EncryptPassphrase string `json:"encryptPassphrase,omitempty"`
	AutoTestRestore   bool   `json:"autoTestRestore,omitempty"`
	WebhookURL        string `json:"webhookUrl,omitempty"`
	Enabled           bool   `json:"enabled"`
	LastRunAt         string `json:"lastRunAt,omitempty"`
	LastStatus        string `json:"lastStatus,omitempty"`
	LastError         string `json:"lastError,omitempty"`
	NextRunAt         string `json:"nextRunAt,omitempty"`
}

type Scheduler struct {
	mu      sync.Mutex
	rules   []BackupScheduleRule
	started bool
	file    string
}

var defaultScheduler = &Scheduler{}

func GetScheduler() *Scheduler {
	return defaultScheduler
}

func (s *Scheduler) storePath() string {
	if s.file != "" {
		return s.file
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		home = os.TempDir()
	}
	s.file = filepath.Join(home, ".planiq_backup_schedules.json")
	return s.file
}

func (s *Scheduler) loadLocked() {
	raw, err := os.ReadFile(s.storePath())
	if err != nil {
		return
	}
	var list []BackupScheduleRule
	if json.Unmarshal(raw, &list) == nil {
		s.rules = list
	}
}

func (s *Scheduler) saveLocked() {
	if raw, err := json.MarshalIndent(s.rules, "", "  "); err == nil {
		_ = os.WriteFile(s.storePath(), raw, 0o600)
	}
}

func (s *Scheduler) List() []BackupScheduleRule {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.rules) == 0 {
		s.loadLocked()
	}
	out := make([]BackupScheduleRule, len(s.rules))
	copy(out, s.rules)
	return out
}

func (s *Scheduler) Save(rule BackupScheduleRule) BackupScheduleRule {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.rules) == 0 {
		s.loadLocked()
	}
	if rule.IntervalMinutes < 5 {
		rule.IntervalMinutes = 60
	}
	if rule.RetentionDays < 1 {
		rule.RetentionDays = 7
	}
	if rule.ID == "" {
		rule.ID = fmt.Sprintf("sched_%d", time.Now().UnixNano())
	}
	rule.NextRunAt = time.Now().UTC().Add(time.Duration(rule.IntervalMinutes) * time.Minute).Format(time.RFC3339)

	replaced := false
	for i := range s.rules {
		if s.rules[i].ID == rule.ID {
			s.rules[i] = rule
			replaced = true
			break
		}
	}
	if !replaced {
		s.rules = append(s.rules, rule)
	}
	s.saveLocked()
	return rule
}

func (s *Scheduler) Delete(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.rules) == 0 {
		s.loadLocked()
	}
	var next []BackupScheduleRule
	for _, r := range s.rules {
		if r.ID != id {
			next = append(next, r)
		}
	}
	s.rules = next
	s.saveLocked()
}

func (s *Scheduler) Toggle(id string) *BackupScheduleRule {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.rules) == 0 {
		s.loadLocked()
	}
	for i := range s.rules {
		if s.rules[i].ID == id {
			s.rules[i].Enabled = !s.rules[i].Enabled
			s.saveLocked()
			cp := s.rules[i]
			return &cp
		}
	}
	return nil
}

// StartLoop starts a lightweight 60s ticker that executes due backup schedules when connected.
func (s *Scheduler) StartLoop(ctx context.Context, getCtx func() (livedb.ConnectionConfig, ToolchainInfo, error)) {
	s.mu.Lock()
	if s.started {
		s.mu.Unlock()
		return
	}
	s.started = true
	s.loadLocked()
	s.mu.Unlock()

	go func() {
		ticker := time.NewTicker(60 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				now := time.Now().UTC()
				rules := s.List()
				for _, r := range rules {
					if !r.Enabled {
						continue
					}
					due := r.NextRunAt == ""
					if !due {
						if t, err := time.Parse(time.RFC3339, r.NextRunAt); err == nil && !now.Before(t) {
							due = true
						}
					}
					if due {
						cfg, tools, err := getCtx()
						if err == nil {
							_, _ = s.ExecuteRule(ctx, cfg, tools, r.ID)
						}
					}
				}
			}
		}
	}()
}

// ExecuteRule runs one scheduled backup immediately and prunes files older than RetentionDays.
func (s *Scheduler) ExecuteRule(ctx context.Context, cfg livedb.ConnectionConfig, tools ToolchainInfo, id string) (string, error) {
	s.mu.Lock()
	var target *BackupScheduleRule
	idx := -1
	for i := range s.rules {
		if s.rules[i].ID == id {
			c := s.rules[i]
			target = &c
			idx = i
			break
		}
	}
	s.mu.Unlock()

	if target == nil {
		return "", fmt.Errorf("schedule %q not found", id)
	}

	if err := os.MkdirAll(target.OutputDir, 0o755); err != nil {
		return "", err
	}

	ext := ".dump"
	if target.Format == "plain" {
		ext = ".sql"
	} else if target.Format == "directory" {
		ext = ""
	}
	stamp := time.Now().Format("20060102_150405")
	outPath := filepath.Join(target.OutputDir, fmt.Sprintf("%s_%s%s", target.Database, stamp, ext))

	req := LogicalBackupRequest{
		Mode:             "full_db",
		Database:         target.Database,
		Format:           target.Format,
		Compression:      target.Compression,
		CompressionLevel: 3,
		ParallelJobs:     tools.RecommendedJobs,
		OutputPath:       outPath,
	}

	cmds, _, _, err := BuildLogicalBackupPlan(cfg, tools, nil, req)
	var runErr error
	if err != nil {
		runErr = err
	} else if len(cmds) > 0 {
		qCtx, cancel := context.WithTimeout(ctx, 30*time.Minute)
		defer cancel()
		c := exec.CommandContext(qCtx, cmds[0].Binary, cmds[0].Args...)
		c.Env = BuildChildEnv(cfg)
		if out, cErr := c.CombinedOutput(); cErr != nil {
			runErr = fmt.Errorf("%w (%s)", cErr, string(out))
		} else {
			_, _, _ = WriteSha256Sidecar(outPath)
			finalPath := outPath
			if target.AutoTestRestore && target.Format != "plain" {
				if tr, tErr := RunTestRestoreSandbox(qCtx, cfg, tools, outPath); tErr == nil && !tr.Passed {
					runErr = fmt.Errorf("auto test restore failed: %s", tr.ErrorMessage)
				}
			}
			if runErr == nil && target.EncryptPassphrase != "" && target.Format != "directory" {
				if encPath, eErr := EncryptBackupFileAES256(outPath, target.EncryptPassphrase); eErr == nil {
					finalPath = encPath
				}
			}
			if runErr == nil && target.OffsiteTarget != "" {
				_, _ = SyncBackupOffsite(qCtx, finalPath, target.OffsiteTarget)
			}
			pruneOlderThan(target.OutputDir, target.Database+"_", target.RetentionDays)
			if target.WebhookURL != "" {
				statusLabel := "SUCCEEDED"
				detail := fmt.Sprintf("Database: %s | File: %s", target.Database, finalPath)
				if runErr != nil {
					statusLabel = "FAILED"
					detail = fmt.Sprintf("Database: %s | Error: %v", target.Database, runErr)
				}
				_ = SendBackupWebhook(qCtx, target.WebhookURL, fmt.Sprintf("PlanIQ Scheduled Backup %s: %s", statusLabel, target.Name), detail)
			}
		}
	}

	s.mu.Lock()
	if idx >= 0 && idx < len(s.rules) {
		s.rules[idx].LastRunAt = time.Now().UTC().Format(time.RFC3339)
		s.rules[idx].NextRunAt = time.Now().UTC().Add(time.Duration(s.rules[idx].IntervalMinutes) * time.Minute).Format(time.RFC3339)
		if runErr != nil {
			s.rules[idx].LastStatus = "failed"
			s.rules[idx].LastError = runErr.Error()
		} else {
			s.rules[idx].LastStatus = "succeeded"
			s.rules[idx].LastError = ""
		}
		s.saveLocked()
	}
	s.mu.Unlock()

	if runErr != nil {
		return "", runErr
	}
	return "Scheduled backup completed: " + outPath, nil
}

func pruneOlderThan(dir, prefix string, days int) {
	if days < 1 {
		return
	}
	cutoff := time.Now().Add(-time.Duration(days) * 24 * time.Hour)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range entries {
		if !strings.HasPrefix(e.Name(), prefix) {
			continue
		}
		if info, err := e.Info(); err == nil && info.ModTime().Before(cutoff) {
			_ = os.RemoveAll(filepath.Join(dir, e.Name()))
		}
	}
}
