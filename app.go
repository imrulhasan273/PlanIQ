package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path"
	"path/filepath"
	sysruntime "runtime"
	"strings"
	"sync"
	"time"

	"github.com/wailsapp/wails/v2/pkg/runtime"
	"github.com/imrulhasan273/PlanIQ/pkg/advisor"
	"github.com/imrulhasan273/PlanIQ/pkg/configdb"
	"github.com/imrulhasan273/PlanIQ/pkg/livedb"
	"github.com/imrulhasan273/PlanIQ/pkg/pgbackup"
	"github.com/imrulhasan273/PlanIQ/pkg/sqlplan"
)

// App struct
type App struct {
	ctx          context.Context
	activeEngine string
}

// NewApp creates a new App application struct
func NewApp() *App {
	return &App{
		activeEngine: "sqlserver",
	}
}

// startup is called when the app starts. The context is saved
// so we can call the runtime methods
func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
	a.fitToCurrentDisplay(ctx)
}

func (a *App) domReady(ctx context.Context) {
	a.fitToCurrentDisplay(ctx)
}

func (a *App) fitToCurrentDisplay(ctx context.Context) {
	if ctx == nil {
		return
	}
	if screens, err := runtime.ScreenGetAll(ctx); err == nil && len(screens) > 0 {
		chosen := screens[0]
		foundCurrent := false
		for _, s := range screens {
			if s.IsCurrent {
				chosen = s
				foundCurrent = true
				break
			}
		}
		if !foundCurrent {
			for _, s := range screens {
				if s.IsPrimary {
					chosen = s
					break
				}
			}
		}
		w, h := chosen.Size.Width, chosen.Size.Height
		if w <= 0 || h <= 0 {
			w, h = chosen.Width, chosen.Height
		}
		if w > 0 && h > 0 {
			runtime.WindowSetSize(ctx, w, h)
			runtime.WindowCenter(ctx)
		}
	}
	runtime.WindowMaximise(ctx)
}

// ParsePlan parses a raw XML string containing a SQL Server ShowPlan
func (a *App) ParsePlan(xmlContent string, planName string) (*sqlplan.PlanAnalysis, error) {
	if planName == "" {
		planName = "Execution Plan"
	}
	return sqlplan.ParseXML(xmlContent, planName)
}

// OpenFileAndParse opens a native file dialog, parses the plan directly on disk,
// and returns the parsed PlanAnalysis struct without sending large raw XML across IPC.
func (a *App) OpenFileAndParse() (*sqlplan.PlanAnalysis, error) {
	selection, err := runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{
		Title: "Select Execution Plan or Deadlock (.sqlplan, .xml, .json, .xdl)",
		Filters: []runtime.FileFilter{
			{
				DisplayName: "Execution Plans & Deadlocks (*.sqlplan;*.xml;*.json;*.xdl)",
				Pattern:     "*.sqlplan;*.xml;*.json;*.xdl",
			},
			{
				DisplayName: "PostgreSQL Plans (*.json)",
				Pattern:     "*.json",
			},
			{
				DisplayName: "SQL Server Plans (*.sqlplan;*.xml)",
				Pattern:     "*.sqlplan;*.xml",
			},
			{
				DisplayName: "Deadlock Graphs (*.xdl)",
				Pattern:     "*.xdl",
			},
			{
				DisplayName: "All Files (*.*)",
				Pattern:     "*.*",
			},
		},
	})
	if err != nil {
		return nil, err
	}
	if selection == "" {
		return nil, nil // user cancelled
	}

	return sqlplan.ParseFile(selection, "")
}

// SelectedPlanFile holds the path, name, and decoded content of a chosen file
type SelectedPlanFile struct {
	Path    string `json:"path"`
	Name    string `json:"name"`
	Content string `json:"content"`
}

// SetActiveEngine sets the currently active database engine filter ("sqlserver" or "postgresql")
func (a *App) SetActiveEngine(engine string) error {
	a.activeEngine = strings.ToLower(engine)
	return nil
}

// GetActiveEngine gets the currently active database engine filter
func (a *App) GetActiveEngine() string {
	if a.activeEngine == "" {
		return "sqlserver"
	}
	return a.activeEngine
}

// OpenFilePicker opens a native file dialog for selecting a plan file filtered by active engine
func (a *App) OpenFilePicker() (*SelectedPlanFile, error) {
	return a.OpenFilePickerForEngine(a.GetActiveEngine())
}

// OpenFilePickerForEngine opens a native file dialog filtered specifically for the requested engine
func (a *App) OpenFilePickerForEngine(engine string) (*SelectedPlanFile, error) {
	engine = strings.ToLower(engine)
	var title string
	var filters []runtime.FileFilter

	if engine == "postgresql" {
		title = "Select PostgreSQL Execution Plan (.json)"
		filters = []runtime.FileFilter{
			{
				DisplayName: "PostgreSQL Execution Plans (*.json)",
				Pattern:     "*.json",
			},
			{
				DisplayName: "All Files (*.*)",
				Pattern:     "*.*",
			},
		}
	} else {
		title = "Select SQL Server Execution Plan or Deadlock (.sqlplan, .xml, .xdl)"
		filters = []runtime.FileFilter{
			{
				DisplayName: "SQL Server Execution Plans (*.sqlplan;*.xml)",
				Pattern:     "*.sqlplan;*.xml",
			},
			{
				DisplayName: "SQL Server Deadlock Graphs (*.xdl)",
				Pattern:     "*.xdl",
			},
			{
				DisplayName: "All Files (*.*)",
				Pattern:     "*.*",
			},
		}
	}

	selection, err := runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{
		Title:   title,
		Filters: filters,
	})
	if err != nil {
		return nil, err
	}
	if selection == "" {
		return nil, nil // user cancelled
	}

	bytes, err := os.ReadFile(selection)
	if err != nil {
		return nil, fmt.Errorf("failed to read file: %w", err)
	}

	utf8Bytes, err := sqlplan.DecodeToUTF8(bytes)
	if err != nil {
		return nil, fmt.Errorf("failed to decode file charset: %w", err)
	}

	return &SelectedPlanFile{
		Path:    selection,
		Name:    filepath.Base(selection),
		Content: string(utf8Bytes),
	}, nil
}

// GetAIAdvice requests optimization recommendations from the AI Advisor
func (a *App) GetAIAdvice(req advisor.AIRequest) (*advisor.AIResponse, error) {
	return advisor.GenerateAdvice(a.ctx, &req)
}

// ComparePlans parses and compares Plan A against Plan B
func (a *App) ComparePlans(xmlA, xmlB, nameA, nameB string) (*sqlplan.PlanComparison, error) {
	if nameA == "" {
		nameA = "Plan A (Baseline)"
	}
	if nameB == "" {
		nameB = "Plan B (Optimized)"
	}
	planA, err := sqlplan.ParseXML(xmlA, nameA)
	if err != nil {
		return nil, fmt.Errorf("failed to parse Plan A: %w", err)
	}
	planB, err := sqlplan.ParseXML(xmlB, nameB)
	if err != nil {
		return nil, fmt.Errorf("failed to parse Plan B: %w", err)
	}
	return sqlplan.ComparePlans(planA, planB), nil
}

// ConnectLiveDB connects to a live SQL Server instance with read-only safety
func (a *App) ConnectLiveDB(cfg livedb.ConnectionConfig) (*livedb.ConnectionStatus, error) {
	client := livedb.GetClient()
	return client.Connect(a.ctx, cfg)
}

// TestSSHTunnel verifies an SSH bastion handshake and reachability of the target database host/port.
func (a *App) TestSSHTunnel(cfg livedb.ConnectionConfig) (string, error) {
	if cfg.SSHTunnel == nil || !cfg.SSHTunnel.Enabled {
		return "", fmt.Errorf("SSH tunnel is not enabled")
	}
	port := cfg.Port
	if port <= 0 {
		if cfg.Engine == "postgresql" {
			port = 5432
		} else {
			port = 1433
		}
	}
	return livedb.TestSSHTunnelConnection(a.ctx, *cfg.SSHTunnel, cfg.Server, port)
}

// PickSSHPrivateKeyFile opens a file dialog (defaulting to ~/.ssh) to select an SSH private key.
func (a *App) PickSSHPrivateKeyFile() (string, error) {
	home, _ := os.UserHomeDir()
	sshDir := filepath.Join(home, ".ssh")
	if _, err := os.Stat(sshDir); err != nil {
		sshDir = home
	}
	return runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{
		Title:            "Select SSH Private Key",
		DefaultDirectory: sshDir,
	})
}

// GetSSHConfigAliases reads non-wildcard Host blocks from ~/.ssh/config for 1-click import.
func (a *App) GetSSHConfigAliases() ([]livedb.SSHConfigAlias, error) {
	return livedb.ListSSHConfigAliases()
}

func profileToLiveConfig(p configdb.DBConnectionProfile) livedb.ConnectionConfig {
	var tun *livedb.SSHTunnelConfig
	if p.SSHTunnel != nil {
		tun = &livedb.SSHTunnelConfig{
			Enabled:        p.SSHTunnel.Enabled,
			Host:           p.SSHTunnel.Host,
			Port:           p.SSHTunnel.Port,
			Username:       p.SSHTunnel.Username,
			AuthType:       p.SSHTunnel.AuthType,
			PrivateKeyPath: p.SSHTunnel.PrivateKeyPath,
			Passphrase:     p.SSHTunnel.Passphrase,
			Password:       p.SSHTunnel.Password,
			StrictHostKey:  p.SSHTunnel.StrictHostKey,
			AllowConsole:   p.SSHTunnel.AllowConsole,
		}
	}
	return livedb.ConnectionConfig{
		Engine:                 p.Engine,
		Server:                 p.Server,
		Port:                   p.Port,
		Database:               p.Database,
		AuthType:               p.AuthType,
		Username:               p.Username,
		Password:               p.Password,
		Encrypt:                p.Encrypt,
		TrustServerCertificate: p.TrustServerCertificate,
		ApplicationIntent:      p.ApplicationIntent,
		TimeoutSeconds:         p.TimeoutSeconds,
		AllowRbacWrite:         p.AllowRbacWrite,
		AllowBackupRestore:     p.AllowBackupRestore,
		Environment:            p.Environment,
		SSHTunnel:              tun,
	}
}

// ComparePostgresSchemas compares two saved PostgreSQL profiles (e.g., DEV -> STG -> PROD) and generates safe migration DDL.
func (a *App) ComparePostgresSchemas(sourceProfileID string, targetProfileID string) (*livedb.SchemaDiffReport, error) {
	store, err := configdb.GetDB()
	if err != nil {
		return nil, err
	}
	list, err := store.GetDBConnections()
	if err != nil {
		return nil, err
	}
	var srcProf, tgtProf *configdb.DBConnectionProfile
	for i := range list {
		if list[i].ID == sourceProfileID {
			srcProf = &list[i]
		}
		if list[i].ID == targetProfileID {
			tgtProf = &list[i]
		}
	}
	if srcProf == nil {
		return nil, fmt.Errorf("source connection profile not found")
	}
	if tgtProf == nil {
		return nil, fmt.Errorf("target connection profile not found")
	}
	return livedb.ComparePostgresSchemas(
		a.ctx,
		srcProf.Name,
		tgtProf.Name,
		srcProf.Environment,
		tgtProf.Environment,
		profileToLiveConfig(*srcProf),
		profileToLiveConfig(*tgtProf),
	)
}

// DisconnectLiveDB closes the active live SQL Server connection
func (a *App) DisconnectLiveDB() error {
	client := livedb.GetClient()
	return client.Disconnect()
}

// StartSSHConsole opens an interactive PTY shell over the active SSH tunnel and streams output events.
func (a *App) StartSSHConsole(cols int, rows int) error {
	client := livedb.GetClient()
	return client.StartSSHConsole(
		cols,
		rows,
		func(chunk string) {
			if a.ctx != nil {
				runtime.EventsEmit(a.ctx, "ssh:console:output", chunk)
			}
		},
		func() {
			if a.ctx != nil {
				runtime.EventsEmit(a.ctx, "ssh:console:closed", true)
			}
		},
	)
}

// WriteSSHConsole forwards input bytes/commands to the active SSH PTY session.
func (a *App) WriteSSHConsole(data string) error {
	return livedb.GetClient().WriteSSHConsole(data)
}

// ResizeSSHConsole resizes the remote SSH PTY window.
func (a *App) ResizeSSHConsole(cols int, rows int) error {
	return livedb.GetClient().ResizeSSHConsole(cols, rows)
}

// CloseSSHConsole closes the active SSH PTY shell without closing the database tunnel.
func (a *App) CloseSSHConsole() error {
	return livedb.GetClient().CloseSSHConsole()
}

// StartSSHConsoleTab opens a named interactive PTY shell tab over the active SSH tunnel.
func (a *App) StartSSHConsoleTab(tabID string, cols int, rows int) error {
	client := livedb.GetClient()
	return client.StartSSHConsoleTab(
		tabID,
		cols,
		rows,
		func(chunk string) {
			if a.ctx != nil {
				runtime.EventsEmit(a.ctx, "ssh:console:output:"+tabID, chunk)
			}
		},
		func() {
			if a.ctx != nil {
				runtime.EventsEmit(a.ctx, "ssh:console:closed:"+tabID, true)
			}
		},
	)
}

// WriteSSHConsoleTab forwards input bytes/commands to a specific SSH PTY tab session.
func (a *App) WriteSSHConsoleTab(tabID string, data string) error {
	return livedb.GetClient().WriteSSHConsoleTab(tabID, data)
}

// ResizeSSHConsoleTab resizes a specific remote SSH PTY tab window.
func (a *App) ResizeSSHConsoleTab(tabID string, cols int, rows int) error {
	return livedb.GetClient().ResizeSSHConsoleTab(tabID, cols, rows)
}

// CloseSSHConsoleTab closes a single SSH PTY tab without closing other tabs or the DB tunnel.
func (a *App) CloseSSHConsoleTab(tabID string) error {
	return livedb.GetClient().CloseSSHConsoleTab(tabID)
}

// UploadSSHBytes uploads base64-encoded file bytes (e.g., drag-and-drop) to remotePath on the VPS.
func (a *App) UploadSSHBytes(remotePath string, base64Data string) (int64, error) {
	raw, err := base64.StdEncoding.DecodeString(base64Data)
	if err != nil {
		return 0, fmt.Errorf("invalid base64 payload: %w", err)
	}
	return livedb.GetClient().UploadBytesToSSH(remotePath, raw)
}

// PickAndUploadFileToSSH opens a local file picker and uploads the selected file to remoteDir on the VPS.
func (a *App) PickAndUploadFileToSSH(remoteDir string) (string, error) {
	if a.ctx == nil {
		return "", fmt.Errorf("application context unavailable")
	}
	localPath, err := runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{
		Title: "Select File to Upload via SSH",
	})
	if err != nil || strings.TrimSpace(localPath) == "" {
		return "", err
	}
	dir := strings.TrimSpace(remoteDir)
	if dir == "" {
		dir = "/tmp"
	}
	remotePath := path.Join(dir, filepath.Base(localPath))
	if _, err := livedb.GetClient().UploadLocalFileToSSH(localPath, remotePath); err != nil {
		return "", err
	}
	return remotePath, nil
}

// DownloadFileFromSSH prompts for a local save location and downloads remotePath from the VPS.
func (a *App) DownloadFileFromSSH(remotePath string) (string, error) {
	if a.ctx == nil {
		return "", fmt.Errorf("application context unavailable")
	}
	remotePath = strings.TrimSpace(remotePath)
	if remotePath == "" {
		return "", fmt.Errorf("remote file path is required")
	}
	savePath, err := runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{
		Title:           "Save Remote File",
		DefaultFilename: path.Base(remotePath),
	})
	if err != nil || strings.TrimSpace(savePath) == "" {
		return "", err
	}
	if _, err := livedb.GetClient().DownloadRemoteFileFromSSH(remotePath, savePath); err != nil {
		return "", err
	}
	return savePath, nil
}

// ListRemoteSSHDir lists files and folders at dir on the active SSH-tunneled VPS.
func (a *App) ListRemoteSSHDir(dir string) (*livedb.RemoteDirListing, error) {
	return livedb.GetClient().ListRemoteSSHDir(dir)
}

// CreateRemoteSSHDir creates a directory on the active SSH-tunneled VPS.
func (a *App) CreateRemoteSSHDir(dir string) error {
	return livedb.GetClient().CreateRemoteSSHDir(dir)
}

// InspectRemoteLinuxUsers runs a read-only inspection of Linux users, groups, SSH keys, and sudoers on the active SSH VPS.
func (a *App) InspectRemoteLinuxUsers() (*livedb.LinuxUsersOverview, error) {
	return livedb.GetClient().InspectRemoteLinuxUsers()
}

// SaveTerminalLogDialog opens a native Save dialog and writes terminal scrollback to a .log or .txt file.
func (a *App) SaveTerminalLogDialog(defaultFilename string, content string) (string, error) {
	if a.ctx == nil {
		return "", fmt.Errorf("application context unavailable")
	}
	if strings.TrimSpace(defaultFilename) == "" {
		defaultFilename = fmt.Sprintf("planiq-ssh-%s.log", time.Now().Format("20060102-150405"))
	}
	savePath, err := runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{
		Title:           "Export Terminal Output",
		DefaultFilename: defaultFilename,
		Filters: []runtime.FileFilter{
			{DisplayName: "Log Files (*.log, *.txt)", Pattern: "*.log;*.txt"},
		},
	})
	if err != nil || strings.TrimSpace(savePath) == "" {
		return "", err
	}
	if err := os.WriteFile(savePath, []byte(content), 0644); err != nil {
		return "", err
	}
	return savePath, nil
}

// GetSSHCustomCommands returns all saved SSH console commands from SQLite.
func (a *App) GetSSHCustomCommands() ([]configdb.SSHCustomCommand, error) {
	store, err := configdb.GetDB()
	if err != nil {
		return nil, err
	}
	return store.GetSSHCustomCommands()
}

// SaveSSHCustomCommand saves or updates a custom SSH console command in SQLite.
func (a *App) SaveSSHCustomCommand(cmd configdb.SSHCustomCommand) (*configdb.SSHCustomCommand, error) {
	store, err := configdb.GetDB()
	if err != nil {
		return nil, err
	}
	return store.SaveSSHCustomCommand(cmd)
}

// DeleteSSHCustomCommand removes a custom SSH console command from SQLite.
func (a *App) DeleteSSHCustomCommand(id string) error {
	store, err := configdb.GetDB()
	if err != nil {
		return err
	}
	return store.DeleteSSHCustomCommand(id)
}

// GetSqlScratchpadItems returns saved snippets or query history from SQLite.
func (a *App) GetSqlScratchpadItems(kind string, limit int) ([]configdb.SqlScratchpadItem, error) {
	store, err := configdb.GetDB()
	if err != nil {
		return nil, err
	}
	return store.GetSqlScratchpadItems(kind, limit)
}

// SaveSqlScratchpadItem saves or updates a SQL scratchpad snippet or query history entry in SQLite.
func (a *App) SaveSqlScratchpadItem(item configdb.SqlScratchpadItem) (*configdb.SqlScratchpadItem, error) {
	store, err := configdb.GetDB()
	if err != nil {
		return nil, err
	}
	return store.SaveSqlScratchpadItem(item)
}

// DeleteSqlScratchpadItem deletes a SQL scratchpad snippet or history entry from SQLite.
func (a *App) DeleteSqlScratchpadItem(id string) error {
	store, err := configdb.GetDB()
	if err != nil {
		return err
	}
	return store.DeleteSqlScratchpadItem(id)
}

// SaveTextExportDialog opens a native Save dialog and writes exported text (CSV, JSON, MD, SQL) to disk.
func (a *App) SaveTextExportDialog(title string, defaultFilename string, filterPattern string, content string) (string, error) {
	if a.ctx == nil {
		return "", fmt.Errorf("application context unavailable")
	}
	if strings.TrimSpace(title) == "" {
		title = "Save Export"
	}
	if strings.TrimSpace(filterPattern) == "" {
		filterPattern = "*.*"
	}
	savePath, err := runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{
		Title:           title,
		DefaultFilename: defaultFilename,
		Filters: []runtime.FileFilter{
			{DisplayName: "Export File", Pattern: filterPattern},
		},
	})
	if err != nil || strings.TrimSpace(savePath) == "" {
		return "", err
	}
	if err := os.WriteFile(savePath, []byte(content), 0644); err != nil {
		return "", err
	}
	return savePath, nil
}

// GetLiveDBStatus returns current connection status
func (a *App) GetLiveDBStatus() livedb.ConnectionStatus {
	client := livedb.GetClient()
	return client.GetStatus()
}

// GetLiveActiveSessions returns currently running user requests from sys.dm_exec_requests
func (a *App) GetLiveActiveSessions(limit int) ([]livedb.ActiveSession, error) {
	client := livedb.GetClient()
	return client.GetActiveSessions(a.ctx, limit)
}

// GetLiveSessionPlan retrieves ShowPlan XML for an in-flight plan handle
func (a *App) GetLiveSessionPlan(planHandleHex string) (string, error) {
	client := livedb.GetClient()
	return client.GetSessionPlan(a.ctx, planHandleHex)
}

// GetLiveQueryPlan captures a live execution plan (PostgreSQL EXPLAIN FORMAT JSON or SQL Server ShowPlan XML) for a SQL query
func (a *App) GetLiveQueryPlan(queryText string) (string, error) {
	client := livedb.GetClient()
	return client.ExplainQuery(a.ctx, queryText)
}

// RunReadOnlySQL executes a read-only query (SELECT/WITH/SHOW/EXPLAIN) for the SQL Scratchpad.
func (a *App) RunReadOnlySQL(queryText string) (*livedb.ReadOnlyQueryResult, error) {
	return livedb.GetClient().RunReadOnlyQuery(a.ctx, queryText)
}

// GetLiveQueryStore pulls top resource-consuming queries from Query Store (default 24h)
func (a *App) GetLiveQueryStore(orderBy string, topN int) ([]livedb.QueryStoreEntry, error) {
	client := livedb.GetClient()
	return client.GetQueryStoreTop(a.ctx, orderBy, topN)
}

// GetLiveQueryStoreWindow pulls top resource-consuming queries within a specific hours window
func (a *App) GetLiveQueryStoreWindow(orderBy string, topN int, hours int) ([]livedb.QueryStoreEntry, error) {
	client := livedb.GetClient()
	return client.GetQueryStoreTopWindow(a.ctx, orderBy, topN, hours)
}

// GetQueryStoreDiagnostic runs lightweight probes to diagnose why Query Store might return no data
func (a *App) GetQueryStoreDiagnostic(hours int) (*livedb.QueryStoreDiagnostic, error) {
	client := livedb.GetClient()
	return client.GetQueryStoreDiagnostic(a.ctx, hours)
}

// GetLiveDPAPerspective returns real server telemetry for SolarWinds DPA perspective tabs
func (a *App) GetLiveDPAPerspective(perspective string) ([]livedb.DPAPerspectiveItem, error) {
	client := livedb.GetClient()
	return client.GetLiveDPAPerspective(a.ctx, perspective)
}

// GetLiveDeadlocks fetches deadlocks from system_health ring buffer
func (a *App) GetLiveDeadlocks(limit int) ([]livedb.LiveDeadlockReport, error) {
	client := livedb.GetClient()
	return client.GetLiveDeadlocks(a.ctx, limit)
}

// GetLiveServerVitals returns CPU, memory, and TempDB pressure metrics
func (a *App) GetLiveServerVitals() (*livedb.ServerVitals, error) {
	client := livedb.GetClient()
	return client.GetServerVitals(a.ctx)
}

// GetLiveWaitStats returns instance-wide cumulative wait statistics
func (a *App) GetLiveWaitStats(limit int) ([]livedb.LiveWaitStat, error) {
	client := livedb.GetClient()
	return client.GetWaitStats(a.ctx, limit)
}

// GetLiveBlockingSessions returns currently active blocking chains and victims
func (a *App) GetLiveBlockingSessions() ([]livedb.LiveBlockingSession, error) {
	client := livedb.GetClient()
	return client.GetBlockingSessions(a.ctx)
}

// GetLiveMissingIndexes returns real-time missing index recommendations
func (a *App) GetLiveMissingIndexes(limit int) ([]livedb.LiveMissingIndex, error) {
	client := livedb.GetClient()
	return client.GetMissingIndexes(a.ctx, limit)
}

// GetLiveTempDBUsage returns TempDB space allocation per SPID
func (a *App) GetLiveTempDBUsage(limit int) ([]livedb.LiveTempDBUsage, error) {
	client := livedb.GetClient()
	return client.GetTempDBUsage(a.ctx, limit)
}

// GetLiveIdleSessions returns sleeping, dormant, and open-transaction sessions
func (a *App) GetLiveIdleSessions(limit int) ([]livedb.IdleSession, error) {
	client := livedb.GetClient()
	return client.GetIdleSessions(a.ctx, limit)
}

// GetLiveAdvisors returns automated AI performance insights and anomaly alerts (SolarWinds DPA Advisors)
func (a *App) GetLiveAdvisors() ([]livedb.PerformanceAdvisor, error) {
	client := livedb.GetClient()
	return client.GetPerformanceAdvisors(a.ctx)
}

// GetLiveWaitHistory returns hourly/daily wait time history and anomalies (SolarWinds DPA Trend Chart)
func (a *App) GetLiveWaitHistory() ([]livedb.WaitTimeHistoryPoint, error) {
	client := livedb.GetClient()
	return client.GetWaitHistory(a.ctx)
}

// SyncSevenDayHistory triggers extraction of 7-day rolling telemetry into local SQLite
func (a *App) SyncSevenDayHistory() (*livedb.SevenDaySyncResult, error) {
	client := livedb.GetClient()
	return client.SyncSevenDayHistory(a.ctx)
}

// GetHistoricalWaitHistory returns stored wait history from local SQLite without requiring live server connection
func (a *App) GetHistoricalWaitHistory(server, database string, days int) ([]configdb.StoredWaitPoint, error) {
	store, err := configdb.GetDB()
	if err != nil {
		return nil, err
	}
	return store.GetStoredWaitHistory(server, database, days)
}

// GetLiveBufferPool returns tables and indexes consuming RAM in buffer pool
func (a *App) GetLiveBufferPool(limit int) ([]livedb.BufferPoolConsumer, error) {
	client := livedb.GetClient()
	return client.GetBufferPoolUsage(a.ctx, limit)
}

// GetLiveUnusedIndexes returns indexes with write overhead but 0 seeks/scans
func (a *App) GetLiveUnusedIndexes(limit int) ([]livedb.UnusedIndex, error) {
	client := livedb.GetClient()
	return client.GetUnusedIndexes(a.ctx, limit)
}

// GetLiveDuplicateIndexes returns overlapping or redundant indexes
func (a *App) GetLiveDuplicateIndexes() ([]livedb.DuplicateIndex, error) {
	client := livedb.GetClient()
	return client.GetDuplicateIndexes(a.ctx)
}

// GetLiveEngineInternals analyzes CPU scheduler quantum exhaustion and NUMA memory balancing
func (a *App) GetLiveEngineInternals() (*livedb.EngineInternalsReport, error) {
	client := livedb.GetClient()
	return client.GetEngineInternals(a.ctx)
}

// GetLivePLEReport provides complete server and per-NUMA Page Life Expectancy diagnostics
// (Feature A: Culprit Attribution & Feature C: NUMA-Aware PLE Heatmap)
func (a *App) GetLivePLEReport() (*livedb.PLEReport, error) {
	client := livedb.GetClient()
	return client.GetPLEReport(a.ctx)
}

// GetLivePgConfigReport retrieves all visible PostgreSQL configurations (pg_settings, postgresql.conf, pg_hba.conf, pg_ident.conf, overrides, and extensions)
func (a *App) GetLivePgConfigReport() (*livedb.PgConfigReport, error) {
	client := livedb.GetClient()
	return client.GetPgConfigReport(a.ctx)
}

// GetLiveSqlServerConfigReport retrieves all visible SQL Server configurations (sys.configurations, scoped configs, DB options, Query Store, files, and trace flags)
func (a *App) GetLiveSqlServerConfigReport() (*livedb.SqlServerConfigReport, error) {
	client := livedb.GetClient()
	return client.GetSqlServerConfigReport(a.ctx)
}

// GetRadarPagePollingConfig retrieves per-subtab polling settings from SQLite
func (a *App) GetRadarPagePollingConfig() (map[string]bool, error) {
	store, err := configdb.GetDB()
	if err != nil {
		return nil, err
	}
	return store.GetRadarPagePollingConfig()
}

// SetRadarPagePolling persists polling enable/disable toggle for a Live Radar subtab to SQLite
func (a *App) SetRadarPagePolling(pageID string, enabled bool) error {
	store, err := configdb.GetDB()
	if err != nil {
		return err
	}
	return store.SetRadarPagePolling(pageID, enabled)
}

// GetSavedDBConnections retrieves all saved database connection profiles from SQLite
func (a *App) GetSavedDBConnections() ([]configdb.DBConnectionProfile, error) {
	store, err := configdb.GetDB()
	if err != nil {
		return nil, err
	}
	return store.GetDBConnections()
}

// SaveDBConnection saves or updates a connection profile in SQLite
func (a *App) SaveDBConnection(p configdb.DBConnectionProfile) (*configdb.DBConnectionProfile, error) {
	store, err := configdb.GetDB()
	if err != nil {
		return nil, err
	}
	return store.SaveDBConnection(p)
}

// DeleteDBConnection removes a connection profile from SQLite
func (a *App) DeleteDBConnection(id string) error {
	store, err := configdb.GetDB()
	if err != nil {
		return err
	}
	return store.DeleteDBConnection(id)
}

// SetDefaultDBConnection sets a connection profile as default in SQLite
func (a *App) SetDefaultDBConnection(id string) error {
	store, err := configdb.GetDB()
	if err != nil {
		return err
	}
	return store.SetDefaultDBConnection(id)
}

// GetAppTheme retrieves the persisted theme ('dark' or 'light') from SQLite
func (a *App) GetAppTheme() (string, error) {
	store, err := configdb.GetDB()
	if err != nil {
		return "dark", err
	}
	return store.GetTheme()
}

// SetAppTheme persists the chosen theme ('dark' or 'light') into SQLite
func (a *App) SetAppTheme(theme string) error {
	store, err := configdb.GetDB()
	if err != nil {
		return err
	}
	return store.SetTheme(theme)
}

// TestDBConnection validates connection parameters against SQL Server without mutating current app state
func (a *App) TestDBConnection(cfg livedb.ConnectionConfig) (*livedb.ConnectionStatus, error) {
	client := livedb.GetClient()
	return client.TestConnection(a.ctx, cfg)
}

// ConnectionPingResult holds reachability and round-trip latency for a saved connection profile.
type ConnectionPingResult struct {
	ID        string `json:"id"`
	OK        bool   `json:"ok"`
	LatencyMs int64  `json:"latencyMs"`
	SshOK     bool   `json:"sshOk"`
	Error     string `json:"error,omitempty"`
}

// TestAllDBConnections concurrently pings all saved connection profiles and returns their latency and status.
func (a *App) TestAllDBConnections() ([]ConnectionPingResult, error) {
	store, err := configdb.GetDB()
	if err != nil {
		return nil, err
	}
	profiles, err := store.GetDBConnections()
	if err != nil {
		return nil, err
	}
	results := make([]ConnectionPingResult, len(profiles))
	client := livedb.GetClient()

	var wg sync.WaitGroup
	for i, p := range profiles {
		wg.Add(1)
		go func(idx int, prof configdb.DBConnectionProfile) {
			defer wg.Done()
			var tun *livedb.SSHTunnelConfig
			if prof.SSHTunnel != nil {
				tun = &livedb.SSHTunnelConfig{
					Enabled:        prof.SSHTunnel.Enabled,
					Host:           prof.SSHTunnel.Host,
					Port:           prof.SSHTunnel.Port,
					Username:       prof.SSHTunnel.Username,
					AuthType:       prof.SSHTunnel.AuthType,
					PrivateKeyPath: prof.SSHTunnel.PrivateKeyPath,
					Passphrase:     prof.SSHTunnel.Passphrase,
					Password:       prof.SSHTunnel.Password,
					StrictHostKey:  prof.SSHTunnel.StrictHostKey,
					AllowConsole:   prof.SSHTunnel.AllowConsole,
				}
			}
			tOut := prof.TimeoutSeconds
			if tOut <= 0 || tOut > 4 {
				tOut = 4
			}
			cfg := livedb.ConnectionConfig{
				Engine:                 prof.Engine,
				Server:                 prof.Server,
				Port:                   prof.Port,
				Database:               prof.Database,
				AuthType:               prof.AuthType,
				Username:               prof.Username,
				Password:               prof.Password,
				Encrypt:                prof.Encrypt,
				TrustServerCertificate: prof.TrustServerCertificate,
				ApplicationIntent:      prof.ApplicationIntent,
				TimeoutSeconds:         tOut,
				SSHTunnel:              tun,
			}
			start := time.Now()
			st, tErr := client.TestConnection(a.ctx, cfg)
			lat := time.Since(start).Milliseconds()
			res := ConnectionPingResult{
				ID:        prof.ID,
				LatencyMs: lat,
			}
			if tErr != nil || st == nil || !st.Connected {
				res.OK = false
				if tErr != nil {
					res.Error = tErr.Error()
				} else if st != nil {
					res.Error = st.ErrorMessage
				} else {
					res.Error = "connection failed"
				}
			} else {
				res.OK = true
				res.SshOK = st.SshTunneled
			}
			results[idx] = res
		}(i, p)
	}
	wg.Wait()
	return results, nil
}


// WindowsUserInfo contains logged-in Windows user details
type WindowsUserInfo struct {
	Username    string `json:"username"`
	Domain      string `json:"domain"`
	FullAccount string `json:"fullAccount"`
}

// ─────────────────────────────────────────────────────────────────────────────
// PostgreSQL Security & RBAC Studio — IPC Methods
// ─────────────────────────────────────────────────────────────────────────────

// GetPgRbacOverview returns all roles, FDWs, and foreign servers for the RBAC Studio overview.
func (a *App) GetPgRbacOverview() (*livedb.PgRbacOverview, error) {
	client := livedb.GetClient()
	return client.PgGetRbacOverview(a.ctx)
}

// SetPgRbacTargetDatabase switches the target database for Security & RBAC Studio queries and DDL execution.
func (a *App) SetPgRbacTargetDatabase(dbName string) error {
	return livedb.GetClient().SetPgRbacTargetDatabase(a.ctx, dbName)
}

// GetPgTablePrivilegesForRole returns table/view-level grants for a role.
func (a *App) GetPgTablePrivilegesForRole(roleName string) ([]livedb.PgObjectPrivilege, error) {
	client := livedb.GetClient()
	return client.PgGetTablePrivilegesForRole(a.ctx, roleName)
}

// GetPgSchemaPrivilegesForRole returns schema-level ACL entries for a role.
func (a *App) GetPgSchemaPrivilegesForRole(roleName string) ([]livedb.PgSchemaPrivilege, error) {
	client := livedb.GetClient()
	return client.PgGetSchemaPrivilegesForRole(a.ctx, roleName)
}

// GetPgDatabasePrivilegesForRole returns database-level ACL entries for a role.
func (a *App) GetPgDatabasePrivilegesForRole(roleName string) ([]livedb.PgDatabasePrivilege, error) {
	client := livedb.GetClient()
	return client.PgGetDatabasePrivilegesForRole(a.ctx, roleName)
}

// GetPgColumnPrivileges returns column-level grants for a role + optional schema/table filter.
func (a *App) GetPgColumnPrivileges(roleName, schema, table string) ([]livedb.PgColumnPrivilege, error) {
	client := livedb.GetClient()
	return client.PgGetColumnPrivileges(a.ctx, roleName, schema, table)
}

// GetPgTableColumns returns all column names of a table/view in ordinal order.
func (a *App) GetPgTableColumns(schema, table string) ([]string, error) {
	client := livedb.GetClient()
	return client.PgGetTableColumns(a.ctx, schema, table)
}

// GetPgSequencePrivilegesForRole returns sequence-level grants for a role.
func (a *App) GetPgSequencePrivilegesForRole(roleName string) ([]livedb.PgObjectPrivilege, error) {
	client := livedb.GetClient()
	return client.PgGetSequencePrivilegesForRole(a.ctx, roleName)
}

// GetPgFunctionPrivilegesForRole returns function/procedure EXECUTE grants for a role.
func (a *App) GetPgFunctionPrivilegesForRole(roleName string) ([]livedb.PgObjectPrivilege, error) {
	client := livedb.GetClient()
	return client.PgGetFunctionPrivilegesForRole(a.ctx, roleName)
}

// GetPgDefaultPrivileges returns all ALTER DEFAULT PRIVILEGES rules.
func (a *App) GetPgDefaultPrivileges() ([]livedb.PgDefaultPrivilege, error) {
	client := livedb.GetClient()
	return client.PgGetDefaultPrivileges(a.ctx)
}

// GetPgRLSPolicies returns all RLS policies in the connected database.
func (a *App) GetPgRLSPolicies() ([]livedb.PgRLSPolicy, error) {
	client := livedb.GetClient()
	return client.PgGetRLSPolicies(a.ctx)
}

// GetPgRLSTableStatuses returns RLS enabled/force status for all tables.
func (a *App) GetPgRLSTableStatuses() ([]livedb.PgRLSTableStatus, error) {
	client := livedb.GetClient()
	return client.PgGetRLSTableStatuses(a.ctx)
}

// GetPgForeignDataWrappers returns all FDW definitions.
func (a *App) GetPgForeignDataWrappers() ([]livedb.PgForeignDataWrapper, error) {
	client := livedb.GetClient()
	return client.PgGetForeignDataWrappers(a.ctx)
}

// GetPgForeignServers returns all foreign server definitions.
func (a *App) GetPgForeignServers() ([]livedb.PgForeignServer, error) {
	client := livedb.GetClient()
	return client.PgGetForeignServers(a.ctx)
}

// GetPgUserMappings returns user mappings for a foreign server (passwords redacted).
// Pass empty serverName to get all mappings.
func (a *App) GetPgUserMappings(serverName string) ([]livedb.PgUserMapping, error) {
	client := livedb.GetClient()
	return client.PgGetUserMappings(a.ctx, serverName)
}

// GetPgRoleParamSettings returns per-role configuration overrides.
// Pass empty roleName to get all settings.
func (a *App) GetPgRoleParamSettings(roleName string) ([]livedb.PgRoleParamSetting, error) {
	client := livedb.GetClient()
	return client.PgGetRoleParamSettings(a.ctx, roleName)
}

// RunPgSecurityAudit executes all security checks and returns findings.
func (a *App) RunPgSecurityAudit() ([]livedb.SecurityAuditFinding, error) {
	client := livedb.GetClient()
	return client.PgRunSecurityAudit(a.ctx)
}

// GetPgSchemaERGraph returns all tables, columns, indexes, FK cardinalities, and RBAC overlay for the ER Map.
func (a *App) GetPgSchemaERGraph(roleName string) (*livedb.PgERGraph, error) {
	client := livedb.GetClient()
	return client.PgGetSchemaERGraph(a.ctx, roleName)
}

// ExecutePgRbacScript runs a DDL script in a transaction on the connected database.
func (a *App) ExecutePgRbacScript(ddl string) error {
	client := livedb.GetClient()
	return client.PgExecuteRbacScript(a.ctx, ddl)
}

// ExecutePgRbacScriptWithMode runs a DDL script either locally or directly on the remote VPS via SSH ("remote_ssh").
func (a *App) ExecutePgRbacScriptWithMode(ddl string, mode string) error {
	client := livedb.GetClient()
	return client.PgExecuteRbacScriptWithMode(a.ctx, ddl, mode)
}

// RunPgImpersonatedQuery runs a SQL query with SET ROLE applied (sandbox mode).
func (a *App) RunPgImpersonatedQuery(roleName, query string) (*livedb.PgQueryResult, error) {
	client := livedb.GetClient()
	return client.PgRunImpersonatedQuery(a.ctx, roleName, query)
}

// RunPgImpersonatedQueryInDB runs an impersonated SQL query against a specific database.
func (a *App) RunPgImpersonatedQueryInDB(roleName, dbName, query string) (*livedb.PgQueryResult, error) {
	client := livedb.GetClient()
	return client.PgRunImpersonatedQueryInDB(a.ctx, roleName, dbName, query)
}

// ─── PostgreSQL Backup & Restore Studio IPCs ──────────────────────────────────

func (a *App) requirePgBackupContext() (livedb.ConnectionConfig, livedb.ConnectionStatus, string, int, error) {
	client := livedb.GetClient()
	cfg, ok := client.GetActiveConfig()
	status := client.GetStatus()
	if !ok || !status.Connected {
		return cfg, status, "", 0, fmt.Errorf("not connected to a PostgreSQL server")
	}
	if cfg.Engine != "postgresql" && status.ServerType != "postgresql" {
		return cfg, status, "", 0, fmt.Errorf("Backup & Restore Studio is only available for PostgreSQL connections")
	}
	if !cfg.AllowBackupRestore {
		return cfg, status, "", 0, fmt.Errorf("Backup & Restore is not enabled for this connection. Check 'Backup & Restore' in connection settings.")
	}
	customBinDir := ""
	if store, err := configdb.GetDB(); err == nil {
		if dir, dErr := store.GetBackupBinDir(); dErr == nil {
			customBinDir = dir
		}
	}
	return cfg, status, customBinDir, 0, nil
}

type cachedPgCatalogEntry struct {
	catalog   *pgbackup.BackupCatalog
	fetchedAt time.Time
}

var (
	pgToolchainCacheMu  sync.Mutex
	pgToolchainCacheKey string
	pgToolchainCached   pgbackup.ToolchainInfo

	pgCatalogCacheMu sync.Mutex
	pgCatalogCache   = map[string]cachedPgCatalogEntry{}
)

func (a *App) detectPgToolchainFast(database string, needCatalog bool) (livedb.ConnectionConfig, pgbackup.ToolchainInfo, *pgbackup.BackupCatalog, error) {
	cfg, status, customBinDir, _, err := a.requirePgBackupContext()
	if err != nil {
		return cfg, pgbackup.ToolchainInfo{}, nil, err
	}
	dbName := strings.TrimSpace(database)
	if dbName == "" {
		dbName = strings.TrimSpace(cfg.Database)
	}
	if dbName == "" {
		dbName = "postgres"
	}

	var catalog *pgbackup.BackupCatalog
	cacheKey := fmt.Sprintf("%s:%d/%s", cfg.Server, cfg.Port, dbName)
	pgCatalogCacheMu.Lock()
	if entry, ok := pgCatalogCache[cacheKey]; ok && time.Since(entry.fetchedAt) < 60*time.Second {
		catalog = entry.catalog
	}
	pgCatalogCacheMu.Unlock()

	if needCatalog && catalog == nil {
		if cat, cErr := pgbackup.FetchBackupCatalog(a.ctx, cfg, dbName); cErr == nil && cat != nil {
			catalog = cat
			pgCatalogCacheMu.Lock()
			pgCatalogCache[cacheKey] = cachedPgCatalogEntry{catalog: cat, fetchedAt: time.Now()}
			pgCatalogCacheMu.Unlock()
		}
	}

	verNum := 0
	verRaw := status.ServerVersion
	if catalog != nil {
		verNum = catalog.ServerVersionNum
		if catalog.ServerVersion != "" {
			verRaw = catalog.ServerVersion
		}
	}

	tcKey := fmt.Sprintf("%s|%d|%s", customBinDir, verNum, verRaw)
	pgToolchainCacheMu.Lock()
	var tools pgbackup.ToolchainInfo
	if pgToolchainCacheKey == tcKey {
		tools = pgToolchainCached
	} else {
		tools = pgbackup.DetectToolchain(customBinDir, verNum, verRaw)
		pgToolchainCacheKey = tcKey
		pgToolchainCached = tools
	}
	pgToolchainCacheMu.Unlock()

	return cfg, tools, catalog, nil
}

func (a *App) detectPgToolchainWithCatalog(database string) (livedb.ConnectionConfig, pgbackup.ToolchainInfo, *pgbackup.BackupCatalog, error) {
	cfg, status, customBinDir, _, err := a.requirePgBackupContext()
	if err != nil {
		return cfg, pgbackup.ToolchainInfo{}, nil, err
	}
	catalog, catErr := pgbackup.FetchBackupCatalog(a.ctx, cfg, database)
	verNum := 0
	verRaw := status.ServerVersion
	if catErr == nil && catalog != nil {
		verNum = catalog.ServerVersionNum
		if catalog.ServerVersion != "" {
			verRaw = catalog.ServerVersion
		}
		dbName := strings.TrimSpace(database)
		if dbName == "" {
			dbName = catalog.ActiveDatabase
		}
		cacheKey := fmt.Sprintf("%s:%d/%s", cfg.Server, cfg.Port, dbName)
		pgCatalogCacheMu.Lock()
		pgCatalogCache[cacheKey] = cachedPgCatalogEntry{catalog: catalog, fetchedAt: time.Now()}
		pgCatalogCacheMu.Unlock()
	}
	tools := pgbackup.DetectToolchain(customBinDir, verNum, verRaw)
	pgToolchainCacheMu.Lock()
	pgToolchainCacheKey = fmt.Sprintf("%s|%d|%s", customBinDir, verNum, verRaw)
	pgToolchainCached = tools
	pgToolchainCacheMu.Unlock()
	return cfg, tools, catalog, nil
}

// GetPgBackupToolchain returns detected PostgreSQL CLI tools and version compatibility metadata.
func (a *App) GetPgBackupToolchain() (*pgbackup.ToolchainInfo, error) {
	_, tools, _, err := a.detectPgToolchainWithCatalog("")
	if err != nil {
		return nil, err
	}
	return &tools, nil
}

// SelectPgBackupBinDir opens a native folder picker for a custom PostgreSQL bin/ directory and persists it.
func (a *App) SelectPgBackupBinDir() (*pgbackup.ToolchainInfo, error) {
	_, status, currentDir, _, err := a.requirePgBackupContext()
	if err != nil {
		return nil, err
	}
	dir, err := runtime.OpenDirectoryDialog(a.ctx, runtime.OpenDialogOptions{
		Title:            "Select PostgreSQL bin/ folder (containing pg_dump, pg_restore, pg_basebackup)",
		DefaultDirectory: currentDir,
	})
	if err != nil {
		return nil, err
	}
	if dir == "" {
		tools := pgbackup.DetectToolchain(currentDir, 0, status.ServerVersion)
		return &tools, nil
	}
	if store, sErr := configdb.GetDB(); sErr == nil {
		_ = store.SetBackupBinDir(dir)
	}
	tools := pgbackup.DetectToolchain(dir, 0, status.ServerVersion)
	return &tools, nil
}

// GetPgBackupCatalog returns databases, tablespaces, schemas, tables, and extensions for Backup & Restore Studio.
func (a *App) GetPgBackupCatalog(database string) (*pgbackup.BackupCatalog, error) {
	cfg, _, _, _, err := a.requirePgBackupContext()
	if err != nil {
		return nil, err
	}
	return pgbackup.FetchBackupCatalog(a.ctx, cfg, database)
}

// GetPgSyncOverview inspects cluster & per-database physical/logical replication and live streams.
func (a *App) GetPgSyncOverview(database string) (*pgbackup.PgSyncOverview, error) {
	cfg, _, _, _, err := a.requirePgBackupContext()
	if err != nil {
		return nil, err
	}
	return pgbackup.FetchPgSyncOverview(a.ctx, cfg, database)
}

// ExecutePgSyncSQL executes replication/pub-sub DDL statements on the selected database.
func (a *App) ExecutePgSyncSQL(database string, sqlText string) (string, error) {
	cfg, _, _, _, err := a.requirePgBackupContext()
	if err != nil {
		return "", err
	}
	return pgbackup.ExecutePgSyncSQL(a.ctx, cfg, database, sqlText)
}

// ResetPgDbSyncToStandalone drops pubs/subs on the selected DB, drops replication slots, and resets wal_level to replica.
func (a *App) ResetPgDbSyncToStandalone(database string, resetWalLevel bool) (string, error) {
	cfg, _, _, _, err := a.requirePgBackupContext()
	if err != nil {
		return "", err
	}
	return pgbackup.ResetPgDbSyncToStandalone(a.ctx, cfg, database, resetWalLevel)
}

// PickPgBackupOutputPath opens a save-file or directory dialog for the chosen backup format.
func (a *App) PickPgBackupOutputPath(format string, defaultName string) (string, error) {
	f := strings.ToLower(strings.TrimSpace(format))
	if f == "directory" || f == "multi_db" || f == "basebackup" || f == "incremental" || f == "combine" || f == "dir" {
		return runtime.OpenDirectoryDialog(a.ctx, runtime.OpenDialogOptions{
			Title: "Select Output Directory for Backup",
		})
	}
	ext := ".dump"
	display := "PostgreSQL Custom Archive (*.dump)"
	switch f {
	case "tar":
		ext = ".tar"
		display = "PostgreSQL Tar Archive (*.tar)"
	case "plain", "sql":
		ext = ".sql"
		display = "Plain SQL Script (*.sql)"
	}
	if defaultName == "" {
		defaultName = "backup" + ext
	}
	return runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{
		Title:           "Select Backup Output File",
		DefaultFilename: defaultName,
		Filters: []runtime.FileFilter{
			{DisplayName: display, Pattern: "*" + ext},
			{DisplayName: "All Files (*.*)", Pattern: "*.*"},
		},
	})
}

// PickPgRestoreSource opens a file or directory dialog for selecting a backup to inspect or restore.
func (a *App) PickPgRestoreSource(isDir bool) (string, error) {
	if isDir {
		return runtime.OpenDirectoryDialog(a.ctx, runtime.OpenDialogOptions{
			Title: "Select PostgreSQL Directory Backup, Physical Backup, or Multi-DB Folder",
		})
	}
	return runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{
		Title: "Select PostgreSQL Backup File (.dump, .tar, .sql, manifest, backup_manifest)",
		Filters: []runtime.FileFilter{
			{DisplayName: "PostgreSQL Backups (*.dump;*.backup;*.tar;*.sql;*.json)", Pattern: "*.dump;*.backup;*.tar;*.sql;*.json"},
			{DisplayName: "All Files (*.*)", Pattern: "*.*"},
		},
	})
}

func (a *App) emitBackupEvents() (func(pgbackup.BackupLogEvent), func(pgbackup.BackupStatusEvent), func(pgbackup.BackupProgressEvent)) {
	onLog := func(ev pgbackup.BackupLogEvent) {
		if a.ctx != nil {
			runtime.EventsEmit(a.ctx, "pg-backup:log", ev)
		}
	}
	onStatus := func(ev pgbackup.BackupStatusEvent) {
		if a.ctx != nil {
			runtime.EventsEmit(a.ctx, "pg-backup:status", ev)
		}
	}
	onProgress := func(ev pgbackup.BackupProgressEvent) {
		if a.ctx != nil {
			runtime.EventsEmit(a.ctx, "pg-backup:progress", ev)
		}
	}
	return onLog, onStatus, onProgress
}

func estimateLogicalBackupBytes(catalog *pgbackup.BackupCatalog, req pgbackup.LogicalBackupRequest) int64 {
	if catalog == nil {
		return 0
	}
	switch req.Mode {
	case "multi_db":
		set := make(map[string]bool)
		for _, d := range req.Databases {
			set[d] = true
		}
		var sum int64
		for _, d := range catalog.Databases {
			if set[d.Name] {
				sum += d.SizeBytes
			}
		}
		return sum
	case "table":
		set := make(map[string]bool)
		for _, t := range req.Tables {
			set[t] = true
		}
		var sum int64
		for _, t := range catalog.Tables {
			if set[t.Schema+"."+t.Name] {
				sum += t.SizeBytes
			}
		}
		return sum
	case "cluster_full":
		var sum int64
		for _, d := range catalog.Databases {
			sum += d.SizeBytes
		}
		return sum
	default:
		for _, d := range catalog.Databases {
			if d.Name == req.Database {
				return d.SizeBytes
			}
		}
		return 0
	}
}

// PreviewPgLogicalBackup builds the CLI preview for logical backups without running anything.
func (a *App) PreviewPgLogicalBackup(req pgbackup.LogicalBackupRequest) (*pgbackup.BackupCommandPreview, error) {
	cfg, tools, catalog, err := a.detectPgToolchainFast(req.Database, req.Mode == "multi_db")
	if err != nil {
		return nil, err
	}
	_, _, preview, bErr := pgbackup.BuildLogicalBackupPlan(cfg, tools, catalog, req)
	if bErr != nil {
		return &preview, bErr
	}
	if strings.EqualFold(strings.TrimSpace(req.ExecutionMode), "remote_ssh") || strings.EqualFold(strings.TrimSpace(req.PathLocation), "remote_vps") {
		_, rHost, rPort, ok := livedb.GetClient().GetActiveSSHTunnelTarget()
		if ok {
			destLabel := req.OutputPath
			if strings.EqualFold(strings.TrimSpace(req.PathLocation), "remote_vps") {
				destLabel = req.OutputPath + " (on VPS)"
			}
			preview.DisplayCommand = fmt.Sprintf(
				"# [Remote SSH Mode — Fast Local pg_dump on VPS %s:%s]\n# 1. Run pg_dump/pg_dumpall locally on VPS (zero tunnel round-trips)\n# 2. Write backup -> %s\n\n%s",
				rHost, rPort, destLabel, preview.DisplayCommand,
			)
		}
	}
	return &preview, nil
}

// StartPgLogicalBackup starts a background pg_dump / pg_dumpall / multi-DB backup job.
func (a *App) StartPgLogicalBackup(req pgbackup.LogicalBackupRequest) (string, error) {
	if strings.TrimSpace(req.OutputPath) == "" {
		return "", fmt.Errorf("please choose an output path before starting the backup")
	}
	cfg, tools, catalog, err := a.detectPgToolchainWithCatalog(req.Database)
	if err != nil {
		return "", err
	}
	onLog, onStatus, onProgress := a.emitBackupEvents()
	estBytes := estimateLogicalBackupBytes(catalog, req)
	if strings.EqualFold(strings.TrimSpace(req.ExecutionMode), "remote_ssh") || strings.EqualFold(strings.TrimSpace(req.PathLocation), "remote_vps") {
		sshClient, rHost, rPort, ok := livedb.GetClient().GetActiveSSHTunnelTarget()
		if !ok {
			return "", fmt.Errorf("Execute on Remote via SSH / Remote VPS Path requires an active SSH-tunneled connection")
		}
		return pgbackup.StartRemoteSSHLogicalBackup(a.ctx, sshClient, rHost, rPort, cfg, req, estBytes, onLog, onStatus, onProgress)
	}
	var tempFiles []string
	filterPath := ""
	if len(req.FilterRules) > 0 {
		fp, fErr := pgbackup.WriteFilterFile(req.FilterRules)
		if fErr != nil {
			return "", fmt.Errorf("failed to write filter file: %w", fErr)
		}
		if fp != "" {
			filterPath = fp
			tempFiles = append(tempFiles, fp)
		}
	}
	cmds, manifest, preview, bErr := pgbackup.BuildLogicalBackupPlan(cfg, tools, catalog, req, filterPath)
	if bErr != nil {
		for _, tf := range tempFiles {
			_ = os.Remove(tf)
		}
		return "", bErr
	}
	dbLabel := req.Database
	if req.Mode == "multi_db" {
		dbLabel = fmt.Sprintf("%d databases", len(req.Databases))
	} else if strings.HasPrefix(req.Mode, "cluster_") {
		dbLabel = "cluster"
	}
	jobMeta := configdb.PgBackupJobRecord{
		Engine:         "postgresql",
		Server:         cfg.Server,
		DatabaseName:   dbLabel,
		Operation:      "backup",
		Mode:           req.Mode,
		Format:         req.Format,
		OutputPath:     req.OutputPath,
		CommandPreview: preview.DisplayCommand,
	}
	manifestDir := ""
	if manifest != nil {
		manifestDir = req.OutputPath
	}
	return pgbackup.GetRunner().StartWithProgress(
		a.ctx, jobMeta, cmds, pgbackup.BuildChildEnv(cfg), manifest, manifestDir, tempFiles,
		estBytes, req.GenerateChecksum, onLog, onStatus, onProgress,
	)
}

// PreviewPgPhysicalBackup builds the CLI preview for pg_basebackup / pg_combinebackup / pg_verifybackup.
func (a *App) PreviewPgPhysicalBackup(req pgbackup.PhysicalBackupRequest) (*pgbackup.BackupCommandPreview, error) {
	cfg, tools, _, err := a.detectPgToolchainFast("", false)
	if err != nil {
		return nil, err
	}
	_, preview, bErr := pgbackup.BuildPhysicalBackupPlan(cfg, tools, req)
	if bErr != nil {
		return &preview, bErr
	}
	if strings.EqualFold(strings.TrimSpace(req.PathLocation), "remote_vps") {
		_, rHost, rPort, ok := livedb.GetClient().GetActiveSSHTunnelTarget()
		if ok {
			preview.DisplayCommand = fmt.Sprintf(
				"# [Remote VPS Path — Direct Physical Execution on %s:%s]\n\n%s",
				rHost, rPort, preview.DisplayCommand,
			)
		}
	}
	return &preview, nil
}

// StartPgPhysicalBackup starts a background physical backup, incremental, combine, or verify job.
func (a *App) StartPgPhysicalBackup(req pgbackup.PhysicalBackupRequest) (string, error) {
	targetOut := req.OutputDir
	if req.Operation == "verify" {
		targetOut = req.VerifyBackupDir
	}
	if strings.TrimSpace(targetOut) == "" {
		return "", fmt.Errorf("please select a target directory before starting")
	}
	if strings.EqualFold(strings.TrimSpace(req.PathLocation), "remote_vps") {
		cfg, _, _, _, err := a.requirePgBackupContext()
		if err != nil {
			return "", err
		}
		sshClient, rHost, rPort, ok := livedb.GetClient().GetActiveSSHTunnelTarget()
		if !ok {
			return "", fmt.Errorf("Remote VPS path requires an active SSH-tunneled connection")
		}
		onLog, onStatus, onProgress := a.emitBackupEvents()
		return pgbackup.StartRemoteSSHPhysicalBackup(a.ctx, sshClient, rHost, rPort, cfg, req, onLog, onStatus, onProgress)
	}
	cfg, tools, catalog, err := a.detectPgToolchainWithCatalog("")
	if err != nil {
		return "", err
	}
	cmds, preview, bErr := pgbackup.BuildPhysicalBackupPlan(cfg, tools, req)
	if bErr != nil {
		return "", bErr
	}
	op := "backup"
	if req.Operation == "verify" {
		op = "verify"
	} else if req.Operation == "combine" {
		op = "combine"
	}
	var estCluster int64
	if catalog != nil && req.Operation == "basebackup" {
		for _, d := range catalog.Databases {
			estCluster += d.SizeBytes
		}
	}
	jobMeta := configdb.PgBackupJobRecord{
		Engine:         "postgresql",
		Server:         cfg.Server,
		DatabaseName:   "cluster",
		Operation:      op,
		Mode:           req.Operation,
		Format:         req.Format,
		OutputPath:     targetOut,
		CommandPreview: preview.DisplayCommand,
	}
	onLog, onStatus, onProgress := a.emitBackupEvents()
	return pgbackup.GetRunner().StartWithProgress(
		a.ctx, jobMeta, cmds, pgbackup.BuildChildEnv(cfg), nil, "", nil,
		estCluster, false, onLog, onStatus, onProgress,
	)
}

// InspectPgBackupTOC inspects an archive backup file or directory via `pg_restore --list`.
func (a *App) InspectPgBackupTOC(sourcePath string) ([]pgbackup.TocEntry, error) {
	_, tools, _, err := a.detectPgToolchainWithCatalog("")
	if err != nil {
		return nil, err
	}
	return pgbackup.InspectArchiveTOC(a.ctx, tools, sourcePath)
}

// ComparePgBackupTOCs compares two pg_dump archives and returns added/removed objects.
func (a *App) ComparePgBackupTOCs(pathA, pathB string) (*pgbackup.TocDiffResult, error) {
	_, tools, _, err := a.detectPgToolchainWithCatalog("")
	if err != nil {
		return nil, err
	}
	return pgbackup.CompareBackupTOCs(a.ctx, tools, pathA, pathB)
}

// RunPgTestRestoreSandbox restores a backup into a temporary scratch DB, verifies tables/rows, and drops it.
func (a *App) RunPgTestRestoreSandbox(sourcePath string) (*pgbackup.TestRestoreResult, error) {
	cfg, tools, _, err := a.detectPgToolchainWithCatalog("")
	if err != nil {
		return nil, err
	}
	return pgbackup.RunTestRestoreSandbox(a.ctx, cfg, tools, sourcePath)
}

// VerifyPgBackupFiles verifies one or multiple backup files/directories (like SQL Server RESTORE VERIFYONLY).
func (a *App) VerifyPgBackupFiles(paths []string) ([]pgbackup.BackupVerifyItemResult, error) {
	_, tools, _, err := a.detectPgToolchainWithCatalog("")
	if err != nil {
		return nil, err
	}
	return pgbackup.VerifyBackupFiles(a.ctx, tools, paths), nil
}

// EncryptPgBackupFile encrypts a backup file with AES-256-GCM.
func (a *App) EncryptPgBackupFile(srcPath, passphrase string) (string, error) {
	return pgbackup.EncryptBackupFileAES256(srcPath, passphrase)
}

// DecryptPgBackupFile decrypts an AES-256-GCM .enc backup file.
func (a *App) DecryptPgBackupFile(encPath, passphrase string) (string, error) {
	return pgbackup.DecryptBackupFileAES256(encPath, passphrase)
}

// CompressPgBackupParallel compresses a plain/tar backup file using zstd -T0, pigz, or builtin gzip.
func (a *App) CompressPgBackupParallel(srcPath, method string) (string, error) {
	outPath, toolUsed, err := pgbackup.CompressBackupParallel(a.ctx, srcPath, method)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%s (via %s)", outPath, toolUsed), nil
}

// SyncPgBackupOffsite uploads/copies a backup to s3://, scp remote, or NAS/local path.
func (a *App) SyncPgBackupOffsite(srcPath, targetUri string) (string, error) {
	return pgbackup.SyncBackupOffsite(a.ctx, srcPath, targetUri)
}

func (a *App) ensureBackupSchedulerStarted() {
	pgbackup.GetScheduler().StartLoop(a.ctx, func() (livedb.ConnectionConfig, pgbackup.ToolchainInfo, error) {
		cfg, tools, _, err := a.detectPgToolchainWithCatalog("")
		return cfg, tools, err
	})
}

// ListPgBackupSchedules returns all configured in-app backup schedules.
func (a *App) ListPgBackupSchedules() []pgbackup.BackupScheduleRule {
	a.ensureBackupSchedulerStarted()
	return pgbackup.GetScheduler().List()
}

// SavePgBackupSchedule creates or updates an in-app backup schedule.
func (a *App) SavePgBackupSchedule(rule pgbackup.BackupScheduleRule) pgbackup.BackupScheduleRule {
	a.ensureBackupSchedulerStarted()
	return pgbackup.GetScheduler().Save(rule)
}

// DeletePgBackupSchedule deletes an in-app backup schedule.
func (a *App) DeletePgBackupSchedule(id string) {
	pgbackup.GetScheduler().Delete(id)
}

// RunPgBackupScheduleNow executes a saved backup schedule immediately.
func (a *App) RunPgBackupScheduleNow(id string) (string, error) {
	cfg, tools, _, err := a.detectPgToolchainWithCatalog("")
	if err != nil {
		return "", err
	}
	return pgbackup.GetScheduler().ExecuteRule(a.ctx, cfg, tools, id)
}

// TogglePgBackupSchedule pauses or resumes an in-app backup schedule.
func (a *App) TogglePgBackupSchedule(id string) *pgbackup.BackupScheduleRule {
	return pgbackup.GetScheduler().Toggle(id)
}

// CheckPgBackupPreflight inspects active ACCESS EXCLUSIVE locks and long-running queries.
func (a *App) CheckPgBackupPreflight(database string) (*pgbackup.PreflightReport, error) {
	cfg, _, _, _, err := a.requirePgBackupContext()
	if err != nil {
		return nil, err
	}
	return pgbackup.CheckPgBackupPreflight(a.ctx, cfg, database)
}

// ScanPgBackupDirectory lists backup files and directories in a storage folder.
func (a *App) ScanPgBackupDirectory(dirPath string) ([]pgbackup.BackupFileEntry, error) {
	return pgbackup.ScanBackupDirectory(dirPath)
}

// DeletePgBackupFile removes a backup file or directory (plus its .sha256 sidecar if present).
func (a *App) DeletePgBackupFile(targetPath string) error {
	clean := filepath.Clean(strings.TrimSpace(targetPath))
	if clean == "" || clean == "." || clean == "/" {
		return fmt.Errorf("invalid target path")
	}
	_ = os.Remove(clean + ".sha256")
	return os.RemoveAll(clean)
}

// SendPgBackupWebhook sends a test or completion notification to a Slack/Discord/HTTP webhook.
func (a *App) SendPgBackupWebhook(webhookURL, title, details string) error {
	return pgbackup.SendBackupWebhook(a.ctx, webhookURL, title, details)
}

// ExportPgBackupAuditReport saves a compliance audit report (Markdown or JSON) of backup jobs.
func (a *App) ExportPgBackupAuditReport(format, content string) (string, error) {
	ext := "md"
	display := "Markdown Audit Report (*.md)"
	if strings.ToLower(strings.TrimSpace(format)) == "json" {
		ext = "json"
		display = "JSON Audit Report (*.json)"
	}
	p, err := runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{
		Title:           "Export Backup Audit Report",
		DefaultFilename: fmt.Sprintf("planiq_backup_audit_%s.%s", time.Now().Format("20060102"), ext),
		Filters:         []runtime.FileFilter{{DisplayName: display, Pattern: "*." + ext}},
	})
	if err != nil || p == "" {
		return p, err
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		return "", err
	}
	return p, nil
}

// InspectPgMultiDbManifest parses planiq-backup-manifest.json from a multi-DB backup directory.
func (a *App) InspectPgMultiDbManifest(sourcePath string) (*pgbackup.MultiDbManifest, error) {
	if _, _, _, _, err := a.requirePgBackupContext(); err != nil {
		return nil, err
	}
	manifest, _, err := pgbackup.ParseMultiDbManifest(sourcePath)
	return manifest, err
}

// PreviewPgRestore builds the CLI preview for pg_restore, psql, or multi-DB restore.
func (a *App) PreviewPgRestore(req pgbackup.RestoreRequest) (*pgbackup.BackupCommandPreview, error) {
	cfg, tools, _, err := a.detectPgToolchainFast("", false)
	if err != nil {
		return nil, err
	}
	_, preview, bErr := pgbackup.BuildRestorePlan(cfg, tools, req, "")
	if bErr != nil {
		return &preview, bErr
	}
	if strings.EqualFold(strings.TrimSpace(req.ExecutionMode), "remote_ssh") || strings.EqualFold(strings.TrimSpace(req.PathLocation), "remote_vps") {
		_, rHost, rPort, ok := livedb.GetClient().GetActiveSSHTunnelTarget()
		if ok {
			step1 := fmt.Sprintf("# 1. Gzip & stream %s -> /tmp/ on VPS", filepath.Base(req.SourcePath))
			if strings.EqualFold(strings.TrimSpace(req.PathLocation), "remote_vps") {
				step1 = fmt.Sprintf("# 1. Read backup directly from VPS path: %s", req.SourcePath)
			}
			preview.DisplayCommand = fmt.Sprintf(
				"# [Remote SSH Mode — Fast Local Execution on VPS %s:%s]\n%s\n# 2. Run %s locally on VPS (zero network round-trips)\n\n%s",
				rHost, rPort, step1,
				func() string {
					if req.SourceKind == "plain_sql" {
						return "psql"
					}
					if req.SourceKind == "multi_db_manifest" {
						return "psql / pg_restore (batch)"
					}
					return "pg_restore"
				}(),
				preview.DisplayCommand,
			)
		}
	}
	return &preview, nil
}

// StartPgRestore runs a pg_restore, psql, or multi-DB batch restore asynchronously.
func (a *App) StartPgRestore(req pgbackup.RestoreRequest) (string, error) {
	if strings.TrimSpace(req.SourcePath) == "" {
		return "", fmt.Errorf("please select a backup source before restoring")
	}
	cfg, tools, _, err := a.detectPgToolchainWithCatalog("")
	if err != nil {
		return "", err
	}
	onLog, onStatus, onProgress := a.emitBackupEvents()
	if strings.EqualFold(strings.TrimSpace(req.ExecutionMode), "remote_ssh") || strings.EqualFold(strings.TrimSpace(req.PathLocation), "remote_vps") {
		sshClient, rHost, rPort, ok := livedb.GetClient().GetActiveSSHTunnelTarget()
		if !ok {
			return "", fmt.Errorf("Execute on Remote via SSH / Remote VPS Path requires an active SSH-tunneled connection")
		}
		return pgbackup.StartRemoteSSHRestore(a.ctx, sshClient, rHost, rPort, cfg, req, onLog, onStatus, onProgress)
	}
	var tempFiles []string
	listFile := ""
	if req.SourceKind == "archive" && len(req.SelectedTocIDs) > 0 {
		entries, tErr := pgbackup.InspectArchiveTOC(a.ctx, tools, req.SourcePath)
		if tErr != nil {
			return "", fmt.Errorf("failed to inspect archive TOC for selective restore: %w", tErr)
		}
		lf, wErr := pgbackup.WriteFilteredTocList(entries, req.SelectedTocIDs)
		if wErr != nil {
			return "", fmt.Errorf("failed to write filtered TOC list: %w", wErr)
		}
		listFile = lf
		tempFiles = append(tempFiles, lf)
	}
	cmds, preview, bErr := pgbackup.BuildRestorePlan(cfg, tools, req, listFile)
	if bErr != nil {
		for _, f := range tempFiles {
			_ = os.Remove(f)
		}
		return "", bErr
	}
	targetDB := req.TargetDatabase
	if req.SourceKind == "multi_db_manifest" {
		targetDB = fmt.Sprintf("%d databases", len(req.SelectedDatabases))
	}
	if req.SafetySnapshotBeforeRestore && req.SourceKind != "multi_db_manifest" && strings.TrimSpace(targetDB) != "" {
		if homeDir, hErr := os.UserHomeDir(); hErr == nil {
			snapDir := filepath.Join(homeDir, "PlanIQ_SafetySnapshots")
			_ = os.MkdirAll(snapDir, 0755)
			snapPath := filepath.Join(snapDir, fmt.Sprintf("%s_pre_restore_%s.dump", targetDB, time.Now().Format("20060102_150405")))
			dumpBin := "pg_dump"
			if t, ok := tools.Tools["pg_dump"]; ok && t.Available && t.Path != "" {
				dumpBin = t.Path
			}
			snapArgs := []string{"-h", cfg.Server, "-p", fmt.Sprintf("%d", cfg.Port)}
			if strings.TrimSpace(cfg.Username) != "" {
				snapArgs = append(snapArgs, "-U", cfg.Username)
			}
			snapArgs = append(snapArgs, "-Fc", "-f", snapPath, targetDB)
			cmds = append([]pgbackup.PlannedCommand{{
				StepLabel: "Safety Snapshot (pg_dump)",
				Binary:    dumpBin,
				Args:      snapArgs,
				Output:    snapPath,
			}}, cmds...)
		}
	}
	jobMeta := configdb.PgBackupJobRecord{
		Engine:         "postgresql",
		Server:         cfg.Server,
		DatabaseName:   targetDB,
		Operation:      "restore",
		Mode:           req.SourceKind,
		Format:         req.SourceKind,
		OutputPath:     req.SourcePath,
		CommandPreview: preview.DisplayCommand,
	}
	restoreEnv := pgbackup.BuildRestoreChildEnv(cfg, req.BoostRestore, req.BoostMem)
	return pgbackup.GetRunner().StartWithProgress(
		a.ctx, jobMeta, cmds, restoreEnv, nil, "", tempFiles, 0, false, onLog, onStatus, onProgress,
	)
}

// CheckPgBackupDiskSpace checks free capacity on the destination volume/mount on Windows, Linux, and macOS.
func (a *App) CheckPgBackupDiskSpace(targetPath string, estimatedBytes int64) (*pgbackup.DiskSpaceInfo, error) {
	info, err := pgbackup.GetFreeDiskSpace(targetPath, estimatedBytes)
	if err != nil {
		return nil, err
	}
	return &info, nil
}

// VerifyPgBackupChecksum validates the .sha256 sidecar file for a logical backup file or folder.
func (a *App) VerifyPgBackupChecksum(targetPath string) (*pgbackup.ChecksumVerifyResult, error) {
	res, err := pgbackup.VerifySha256Sidecar(targetPath)
	if err != nil {
		return nil, err
	}
	return &res, nil
}

// GetPgPitrStatus queries wal_level, archive_mode, archive_command, and pg_stat_archiver for PITR readiness.
func (a *App) GetPgPitrStatus() (*pgbackup.PitrStatus, error) {
	cfg, _, _, _, err := a.requirePgBackupContext()
	if err != nil {
		return nil, err
	}
	return pgbackup.FetchPitrStatus(a.ctx, cfg)
}

// GeneratePgBackupScript builds a standalone Windows PowerShell (.ps1) or Linux Bash (.sh) backup script.
func (a *App) GeneratePgBackupScript(req pgbackup.ScriptExportRequest) (string, error) {
	cfg, _, _, _, err := a.requirePgBackupContext()
	if err != nil {
		return "", err
	}
	return pgbackup.GenerateAutomationScript(cfg, req), nil
}

// SavePgBackupScriptFile opens a native save dialog and writes a generated .ps1 or .sh automation script.
func (a *App) SavePgBackupScriptFile(defaultName string, content string) (string, error) {
	extFilter := runtime.FileFilter{DisplayName: "All Files (*.*)", Pattern: "*.*"}
	if strings.HasSuffix(strings.ToLower(defaultName), ".ps1") {
		extFilter = runtime.FileFilter{DisplayName: "PowerShell Script (*.ps1)", Pattern: "*.ps1"}
	} else if strings.HasSuffix(strings.ToLower(defaultName), ".sh") {
		extFilter = runtime.FileFilter{DisplayName: "Shell Script (*.sh)", Pattern: "*.sh"}
	}
	p, err := runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{
		Title:           "Save Automation Backup Script",
		DefaultFilename: defaultName,
		Filters:         []runtime.FileFilter{extFilter, {DisplayName: "All Files (*.*)", Pattern: "*.*"}},
	})
	if err != nil || p == "" {
		return p, err
	}
	if wErr := os.WriteFile(p, []byte(content), 0o755); wErr != nil {
		return "", wErr
	}
	return p, nil
}

// GetPgBackupProfiles loads saved reusable backup templates from SQLite.
func (a *App) GetPgBackupProfiles() ([]configdb.PgBackupProfile, error) {
	store, err := configdb.GetDB()
	if err != nil {
		return nil, err
	}
	return store.GetBackupProfiles()
}

// SavePgBackupProfile saves or updates a reusable backup template in SQLite.
func (a *App) SavePgBackupProfile(p configdb.PgBackupProfile) (*configdb.PgBackupProfile, error) {
	store, err := configdb.GetDB()
	if err != nil {
		return nil, err
	}
	return store.SaveBackupProfile(p)
}

// DeletePgBackupProfile deletes a saved backup template from SQLite.
func (a *App) DeletePgBackupProfile(id string) error {
	store, err := configdb.GetDB()
	if err != nil {
		return err
	}
	return store.DeleteBackupProfile(id)
}

func (a *App) resolveCloneConfigs(req pgbackup.DirectCloneRequest) (livedb.ConnectionConfig, livedb.ConnectionConfig, error) {
	srcCfg, _, _, _, err := a.requirePgBackupContext()
	if err != nil {
		return srcCfg, srcCfg, err
	}
	dstCfg := srcCfg
	if strings.TrimSpace(req.TargetProfileID) != "" {
		store, sErr := configdb.GetDB()
		if sErr != nil {
			return srcCfg, dstCfg, sErr
		}
		profiles, lErr := store.GetDBConnections()
		if lErr != nil {
			return srcCfg, dstCfg, lErr
		}
		found := false
		for _, p := range profiles {
			if p.ID == req.TargetProfileID {
				dstCfg = livedb.ConnectionConfig{
					Engine:                 p.Engine,
					Server:                 p.Server,
					Port:                   p.Port,
					Database:               p.Database,
					AuthType:               p.AuthType,
					Username:               p.Username,
					Password:               p.Password,
					Encrypt:                p.Encrypt,
					TrustServerCertificate: p.TrustServerCertificate,
					TimeoutSeconds:         p.TimeoutSeconds,
				}
				found = true
				break
			}
		}
		if !found {
			return srcCfg, dstCfg, fmt.Errorf("selected target connection profile not found")
		}
	}
	return srcCfg, dstCfg, nil
}

// PreviewPgDirectClone returns the streaming pg_dump | pg_restore preview for zero-disk DB cloning.
func (a *App) PreviewPgDirectClone(req pgbackup.DirectCloneRequest) (*pgbackup.BackupCommandPreview, error) {
	srcCfg, dstCfg, err := a.resolveCloneConfigs(req)
	if err != nil {
		return nil, err
	}
	_, tools, _, tErr := a.detectPgToolchainWithCatalog(req.SourceDatabase)
	if tErr != nil {
		return nil, tErr
	}
	_, _, _, preview, bErr := pgbackup.BuildDirectClonePlan(srcCfg, dstCfg, tools, req)
	if bErr != nil {
		return &preview, bErr
	}
	return &preview, nil
}

// StartPgDirectClone executes a zero-disk streaming pg_dump | pg_restore clone between DBs or servers.
func (a *App) StartPgDirectClone(req pgbackup.DirectCloneRequest) (string, error) {
	srcCfg, dstCfg, err := a.resolveCloneConfigs(req)
	if err != nil {
		return "", err
	}
	_, tools, _, tErr := a.detectPgToolchainWithCatalog(req.SourceDatabase)
	if tErr != nil {
		return "", tErr
	}
	dumpCmd, restoreCmd, analyzeCmd, preview, bErr := pgbackup.BuildDirectClonePlan(srcCfg, dstCfg, tools, req)
	if bErr != nil {
		return "", bErr
	}
	targetLabel := dstCfg.Server + "/" + strings.TrimSpace(req.TargetDatabase)
	jobMeta := configdb.PgBackupJobRecord{
		Engine:         "postgresql",
		Server:         srcCfg.Server,
		DatabaseName:   req.SourceDatabase + " -> " + req.TargetDatabase,
		Operation:      "clone",
		Mode:           "direct_pipe",
		Format:         "stream",
		OutputPath:     targetLabel,
		CommandPreview: preview.DisplayCommand,
	}
	onLog, onStatus, _ := a.emitBackupEvents()
	preCmds := pgbackup.BuildDirectClonePreCreateCmds(dstCfg, tools, req)
	return pgbackup.GetRunner().StartPipeClone(
		a.ctx, jobMeta, preCmds, dumpCmd, pgbackup.BuildChildEnv(srcCfg), restoreCmd,
		pgbackup.BuildRestoreChildEnv(dstCfg, true, "512MB"), analyzeCmd, onLog, onStatus,
	)
}

// CancelPgBackupJob cancels the active backup or restore process if one is running.
func (a *App) CancelPgBackupJob() error {
	return pgbackup.GetRunner().CancelActive()
}

// GetPgBackupJobs returns recorded PostgreSQL backup & restore job history from SQLite.
func (a *App) GetPgBackupJobs() ([]configdb.PgBackupJobRecord, error) {
	store, err := configdb.GetDB()
	if err != nil {
		return nil, err
	}
	return store.GetBackupJobs(200)
}

// DeletePgBackupJob deletes a backup job entry from SQLite history.
func (a *App) DeletePgBackupJob(id string) error {
	store, err := configdb.GetDB()
	if err != nil {
		return err
	}
	return store.DeleteBackupJob(id)
}

// OpenBackupFolderInOS opens the OS file manager on the backup file's folder or backup directory.
func (a *App) OpenBackupFolderInOS(targetPath string) error {
	p := strings.TrimSpace(targetPath)
	if p == "" {
		return fmt.Errorf("no path specified")
	}
	dir := p
	if st, err := os.Stat(p); err == nil {
		if !st.IsDir() {
			dir = filepath.Dir(p)
		}
	} else {
		dir = filepath.Dir(p)
	}
	switch sysruntime.GOOS {
	case "windows":
		return exec.Command("explorer", dir).Start()
	case "darwin":
		return exec.Command("open", dir).Start()
	default:
		return exec.Command("xdg-open", dir).Start()
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// PostgreSQL Multi-DB Compare Studio
// ─────────────────────────────────────────────────────────────────────────────

func resolvePgCompareTargetConfig(profileID string, dbOverride string) (livedb.ConnectionConfig, error) {
	pid := strings.TrimSpace(profileID)
	if pid == "" || pid == "__active__" {
		client := livedb.GetClient()
		cfg, ok := client.GetActiveConfig()
		if !ok {
			return livedb.ConnectionConfig{}, fmt.Errorf("no active database connection")
		}
		if strings.ToLower(strings.TrimSpace(cfg.Engine)) != "postgresql" && cfg.Port != 5432 {
			return livedb.ConnectionConfig{}, fmt.Errorf("active connection is not PostgreSQL")
		}
		// Active client already binds 127.0.0.1:localPort when tunneled; don't re-dial SSH tunnel.
		if client.GetStatus().SshTunneled {
			cfg.SSHTunnel = nil
		}
		if strings.TrimSpace(dbOverride) != "" {
			cfg.Database = strings.TrimSpace(dbOverride)
		}
		return cfg, nil
	}

	store, err := configdb.GetDB()
	if err != nil {
		return livedb.ConnectionConfig{}, err
	}
	list, err := store.GetDBConnections()
	if err != nil {
		return livedb.ConnectionConfig{}, err
	}
	for _, p := range list {
		if p.ID == pid {
			cfg := profileToLiveConfig(p)
			if strings.TrimSpace(dbOverride) != "" {
				cfg.Database = strings.TrimSpace(dbOverride)
			}
			return cfg, nil
		}
	}
	return livedb.ConnectionConfig{}, fmt.Errorf("saved connection profile %q not found", profileID)
}

func resolvePgCompareTargets(inputs []livedb.PgCompareTargetInput) ([]livedb.PgCompareResolvedTarget, error) {
	resolved := make([]livedb.PgCompareResolvedTarget, 0, len(inputs))
	for _, in := range inputs {
		if strings.TrimSpace(in.SnapshotID) != "" || in.ProfileID == "__snapshot__" {
			store, err := configdb.GetDB()
			if err != nil {
				return nil, err
			}
			rec, err := store.GetSchemaSnapshot(strings.TrimSpace(in.SnapshotID))
			if err != nil {
				return nil, fmt.Errorf("snapshot %q not found: %w", in.Label, err)
			}
			var snap livedb.PgMultiSnapshot
			if err := json.Unmarshal([]byte(rec.SnapshotJSON), &snap); err != nil {
				return nil, fmt.Errorf("decode snapshot %q: %w", rec.Name, err)
			}
			resolved = append(resolved, livedb.PgCompareResolvedTarget{
				PgCompareTargetInput: in,
				PreloadedSnapshot:    &snap,
			})
			continue
		}
		cfg, err := resolvePgCompareTargetConfig(in.ProfileID, in.Database)
		if err != nil {
			return nil, fmt.Errorf("target %q: %w", in.Label, err)
		}
		resolved = append(resolved, livedb.PgCompareResolvedTarget{
			PgCompareTargetInput: in,
			Config:               cfg,
		})
	}
	return resolved, nil
}

// ListPgCompareDatabases returns non-template databases on the active server or a saved PG profile.
func (a *App) ListPgCompareDatabases(profileID string) ([]string, error) {
	cfg, err := resolvePgCompareTargetConfig(profileID, "")
	if err != nil {
		return nil, err
	}
	return livedb.ListPgDatabasesForConfig(a.ctx, cfg)
}

// LoadPgCompareScopeCatalog returns the deduplicated union of schemas and tables across compare targets.
func (a *App) LoadPgCompareScopeCatalog(targets []livedb.PgCompareTargetInput) (*livedb.PgCompareCatalogInfo, error) {
	resolved, err := resolvePgCompareTargets(targets)
	if err != nil {
		return nil, err
	}
	return livedb.LoadPgCompareScopeCatalog(a.ctx, resolved)
}

// ComparePgDatabases runs an N-way PostgreSQL comparison across multiple targets and scope filters.
func (a *App) ComparePgDatabases(req livedb.PgMultiCompareRequest) (*livedb.PgMultiCompareReport, error) {
	resolved, err := resolvePgCompareTargets(req.Targets)
	if err != nil {
		return nil, err
	}
	return livedb.ComparePgDatabases(a.ctx, resolved, req.Options)
}

// ComparePgTableRows compares rows between a baseline and target PostgreSQL table by primary key.
func (a *App) ComparePgTableRows(req livedb.PgTableRowDiffRequest) (*livedb.PgTableRowDiffResult, error) {
	resolved, err := resolvePgCompareTargets([]livedb.PgCompareTargetInput{req.BaselineTarget, req.Target})
	if err != nil {
		return nil, err
	}
	if len(resolved) < 2 {
		return nil, fmt.Errorf("both baseline and target connections are required")
	}
	return livedb.ComparePgTableRows(a.ctx, resolved[0], resolved[1], req.Schema, req.Table, req.Limit)
}

// SavePgCompareReportFile saves a generated Multi-DB Compare report (HTML, CSV, MD, JSON, SQL) via dialog.
func (a *App) SavePgCompareReportFile(defaultFilename string, content string, format string) (string, error) {
	if a.ctx == nil {
		return "", fmt.Errorf("application context unavailable")
	}
	ext := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(format)), ".")
	if ext == "" {
		ext = "html"
	}
	display := "Report Files (*." + ext + ")"
	switch ext {
	case "html":
		display = "HTML Report (*.html)"
	case "csv":
		display = "CSV File (*.csv)"
	case "md":
		display = "Markdown Report (*.md)"
	case "json":
		display = "JSON Report (*.json)"
	case "sql":
		display = "PostgreSQL Sync Script (*.sql)"
	}
	p, err := runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{
		Title:           "Export Multi-DB Comparison Report",
		DefaultFilename: defaultFilename,
		Filters:         []runtime.FileFilter{{DisplayName: display, Pattern: "*." + ext}},
	})
	if err != nil || strings.TrimSpace(p) == "" {
		return "", err
	}
	if err := os.WriteFile(p, []byte(content), 0644); err != nil {
		return "", err
	}
	return p, nil
}

// CapturePgCompareSnapshot captures a live PostgreSQL schema snapshot and saves it to SQLite
// for Time-Travel Drift comparisons (e.g., PROD Today vs PROD Last Week).
func (a *App) CapturePgCompareSnapshot(
	profileID string,
	database string,
	name string,
	tag string,
	environment string,
) (*configdb.PgSchemaSnapshotSummary, error) {
	cfg, err := resolvePgCompareTargetConfig(profileID, database)
	if err != nil {
		return nil, err
	}
	snap, schemaCnt, tableCnt, objCnt, err := livedb.CapturePgSchemaSnapshot(a.ctx, cfg)
	if err != nil {
		return nil, err
	}
	raw, err := json.Marshal(snap)
	if err != nil {
		return nil, fmt.Errorf("encode schema snapshot: %w", err)
	}
	store, err := configdb.GetDB()
	if err != nil {
		return nil, err
	}
	dbName := strings.TrimSpace(cfg.Database)
	if dbName == "" {
		dbName = strings.TrimSpace(database)
	}
	snapName := strings.TrimSpace(name)
	if snapName == "" {
		snapName = fmt.Sprintf("%s · %s", dbName, time.Now().Format("2006-01-02 15:04"))
	}
	envVal := strings.TrimSpace(environment)
	if envVal == "" {
		envVal = cfg.Environment
	}
	srcLabel := fmt.Sprintf("%s:%d/%s", cfg.Server, cfg.Port, dbName)
	return store.SaveSchemaSnapshot(configdb.PgSchemaSnapshotRecord{
		PgSchemaSnapshotSummary: configdb.PgSchemaSnapshotSummary{
			Name:         snapName,
			Tag:          tag,
			SourceLabel:  srcLabel,
			Environment:  envVal,
			DatabaseName: dbName,
			SchemaCount:  schemaCnt,
			TableCount:   tableCnt,
			ObjectCount:  objCnt,
			SizeBytes:    int64(len(raw)),
		},
		SnapshotJSON: string(raw),
	})
}

// ListPgCompareSnapshots lists saved PostgreSQL schema snapshots metadata from SQLite.
func (a *App) ListPgCompareSnapshots() ([]configdb.PgSchemaSnapshotSummary, error) {
	store, err := configdb.GetDB()
	if err != nil {
		return nil, err
	}
	return store.ListSchemaSnapshots()
}

// DeletePgCompareSnapshot removes a saved PostgreSQL schema snapshot from SQLite.
func (a *App) DeletePgCompareSnapshot(id string) error {
	store, err := configdb.GetDB()
	if err != nil {
		return err
	}
	return store.DeleteSchemaSnapshot(id)
}

// SavePgComparePreset saves or updates a reusable Multi-DB Compare preset in SQLite.
func (a *App) SavePgComparePreset(id string, name string, description string, payloadJSON string) (*configdb.PgComparePreset, error) {
	if strings.TrimSpace(name) == "" {
		return nil, fmt.Errorf("preset name is required")
	}
	store, err := configdb.GetDB()
	if err != nil {
		return nil, err
	}
	return store.SaveComparePreset(configdb.PgComparePreset{
		ID:          id,
		Name:        name,
		Description: description,
		PayloadJSON: payloadJSON,
	})
}

// ListPgComparePresets lists all saved Multi-DB Compare presets from SQLite.
func (a *App) ListPgComparePresets() ([]configdb.PgComparePreset, error) {
	store, err := configdb.GetDB()
	if err != nil {
		return nil, err
	}
	return store.ListComparePresets()
}

// DeletePgComparePreset deletes a saved Multi-DB Compare preset from SQLite.
func (a *App) DeletePgComparePreset(id string) error {
	store, err := configdb.GetDB()
	if err != nil {
		return err
	}
	return store.DeleteComparePreset(id)
}

// ─────────────────────────────────────────────────────────────────────────────

// GetCurrentWindowsUser returns the logged-in Windows OS user and domain
func (a *App) GetCurrentWindowsUser() WindowsUserInfo {
	domain := os.Getenv("USERDOMAIN")
	username := os.Getenv("USERNAME")
	full := username

	u, err := user.Current()
	if err == nil && u.Username != "" {
		full = u.Username
		parts := strings.Split(u.Username, "\\")
		if len(parts) > 1 {
			domain = parts[0]
			username = parts[1]
		} else {
			username = u.Username
		}
	}
	if username == "" {
		username = os.Getenv("USER")
	}
	if username == "" {
		username = "User"
	}
	if domain != "" && !strings.Contains(full, "\\") {
		full = fmt.Sprintf("%s\\%s", domain, username)
	}
	return WindowsUserInfo{
		Username:    username,
		Domain:      domain,
		FullAccount: full,
	}
}


