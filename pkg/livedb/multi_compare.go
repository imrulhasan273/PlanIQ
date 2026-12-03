package livedb

import (
	"context"
	"database/sql"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"
)

// ─────────────────────────────────────────────────────────────────────────────
// PostgreSQL Multi-DB Compare Studio
// Compares 2..N PostgreSQL databases across saved profiles and/or databases on
// the active server, with Full DB, Schema, or Table scoping.
// ─────────────────────────────────────────────────────────────────────────────

// PgCompareTargetInput describes a single database target or saved snapshot selected in UI.
type PgCompareTargetInput struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	ProfileID   string `json:"profileId"` // "__active__", saved profile ID, or "__snapshot__"
	Environment string `json:"environment,omitempty"`
	Database    string `json:"database"`
	IsBaseline  bool   `json:"isBaseline"`
	SnapshotID  string `json:"snapshotId,omitempty"`
	SnapshotAt  string `json:"snapshotAt,omitempty"`
}

// PgCompareResolvedTarget pairs UI target metadata with resolved ConnectionConfig or PreloadedSnapshot.
type PgCompareResolvedTarget struct {
	PgCompareTargetInput
	Config            ConnectionConfig
	PreloadedSnapshot *PgMultiSnapshot `json:"-"`
}

// PgCompareCatalogInfo contains the deduplicated union of schemas and tables
// across all selected compare targets, plus any per-target connection errors.
type PgCompareCatalogInfo struct {
	Schemas        []string            `json:"schemas"`
	TablesBySchema map[string][]string `json:"tablesBySchema"`
	AllTables      []string            `json:"allTables"`
	TargetErrors   map[string]string   `json:"targetErrors,omitempty"`
}

// PgMultiCompareOptions controls comparison scope, categories, verification, and noise filters.
type PgMultiCompareOptions struct {
	ScopeMode           string   `json:"scopeMode"` // "full" | "schemas" | "tables"
	Schemas             []string `json:"schemas"`
	Tables              []string `json:"tables"` // "schema.table"
	IncludeTables       bool     `json:"includeTables"`
	IncludeIndexes      bool     `json:"includeIndexes"`
	IncludeConstraints  bool     `json:"includeConstraints"`
	IncludeViews        bool     `json:"includeViews"`
	IncludeFunctions    bool     `json:"includeFunctions"`
	IncludeTriggers     bool     `json:"includeTriggers"`
	IncludeSequences    bool     `json:"includeSequences"`
	IncludeTypes        bool     `json:"includeTypes"`
	IncludeExtensions   bool     `json:"includeExtensions"`
	IncludeRLS          bool     `json:"includeRls"`
	RowCountMode        string   `json:"rowCountMode"` // "none" | "estimate" | "exact"
	RowCountWorkers     int      `json:"rowCountWorkers,omitempty"` // <=1 = sequential, 2..8 = parallel workers per DB
	IncludeDataChecksum bool     `json:"includeDataChecksum"`
	IncludePrivileges   bool     `json:"includePrivileges"`
	IgnoreWhitespace    bool     `json:"ignoreWhitespace"`
	IgnoreColumnOrder   bool     `json:"ignoreColumnOrder"`
	IgnoreSequenceValue bool     `json:"ignoreSequenceValue"`
	IgnoreComments      bool     `json:"ignoreComments"`
	ExecutionMode       string   `json:"executionMode,omitempty"` // "local" | "remote_ssh"
}

// PgMultiCompareRequest is sent from the frontend to execute a multi-DB comparison.
type PgMultiCompareRequest struct {
	Targets []PgCompareTargetInput `json:"targets"`
	Options PgMultiCompareOptions  `json:"options"`
}

// PgCompareAttributeDiff represents one property/attribute compared across all targets.
type PgCompareAttributeDiff struct {
	Field    string            `json:"field"`
	Values   map[string]string `json:"values"`
	AllMatch bool              `json:"allMatch"`
}

// PgCompareColumnDiff compares a single table column across all targets.
type PgCompareColumnDiff struct {
	ColumnName  string            `json:"columnName"`
	Status      string            `json:"status"` // "match" | "mismatch" | "missing" | "extra"
	Definitions map[string]string `json:"definitions"`
	DiffReasons []string          `json:"diffReasons,omitempty"`
}

// PgCompareObjectCell describes one object's state inside one target DB.
type PgCompareObjectCell struct {
	Status     string `json:"status"` // "match" | "mismatch" | "missing" | "extra" | "absent" | "error"
	Summary    string `json:"summary"`
	Definition string `json:"definition"`
	RowCount   *int64 `json:"rowCount,omitempty"`
	DataHash   string `json:"dataHash,omitempty"`
	SyncSQL    string `json:"syncSql,omitempty"`
	IsBreaking bool   `json:"isBreaking,omitempty"`
	RiskLevel  string `json:"riskLevel,omitempty"` // "safe" | "caution" | "breaking"
}

// PgCompareObjectRow represents one compared database object across all targets.
type PgCompareObjectRow struct {
	Key            string                         `json:"key"`
	Category       string                         `json:"category"` // schema, table, index, constraint, view, matview, function, trigger, sequence, type, extension, rls
	Schema         string                         `json:"schema"`
	Name           string                         `json:"name"`
	ParentTable    string                         `json:"parentTable,omitempty"`
	OverallStatus  string                         `json:"overallStatus"` // "match" | "mismatch" | "missing" | "extra"
	DiffSummary    string                         `json:"diffSummary"`
	Cells          map[string]PgCompareObjectCell `json:"cells"`
	ColumnDiffs    []PgCompareColumnDiff          `json:"columnDiffs,omitempty"`
	AttributeDiffs []PgCompareAttributeDiff       `json:"attributeDiffs,omitempty"`
	IsBreaking     bool                           `json:"isBreaking,omitempty"`
	RiskLevel      string                         `json:"riskLevel,omitempty"` // "safe" | "caution" | "breaking"
}

// PgCompareDbSummary summarizes match/mismatch metrics and full sync script for one DB target.
type PgCompareDbSummary struct {
	TargetID      string  `json:"targetId"`
	Label         string  `json:"label"`
	Environment   string  `json:"environment,omitempty"`
	Database      string  `json:"database"`
	IsBaseline    bool    `json:"isBaseline"`
	Connected     bool    `json:"connected"`
	Error         string  `json:"error,omitempty"`
	DurationMs    int64   `json:"durationMs"`
	TotalObjects  int     `json:"totalObjects"`
	Matched       int     `json:"matched"`
	Mismatched    int     `json:"mismatched"`
	Missing       int     `json:"missing"`
	Extra         int     `json:"extra"`
	ParityPercent float64 `json:"parityPercent"`
	SyncSQL       string  `json:"syncSql"`
}

// PgMultiCompareReport is the complete Match / Mismatch report returned to the UI.
type PgMultiCompareReport struct {
	GeneratedAt          string               `json:"generatedAt"`
	BaselineID           string               `json:"baselineId"`
	BaselineLabel        string               `json:"baselineLabel"`
	ScopeMode            string               `json:"scopeMode"`
	SelectedSchemas      []string             `json:"selectedSchemas,omitempty"`
	SelectedTables       []string             `json:"selectedTables,omitempty"`
	DurationMs           int64                `json:"durationMs"`
	TotalObjects         int                  `json:"totalObjects"`
	MatchedObjects       int                  `json:"matchedObjects"`
	MismatchedObjects    int                  `json:"mismatchedObjects"`
	MissingObjects       int                  `json:"missingObjects"`
	ExtraObjects         int                  `json:"extraObjects"`
	OverallParityPercent float64              `json:"overallParityPercent"`
	Summaries            []PgCompareDbSummary `json:"summaries"`
	Rows                 []PgCompareObjectRow `json:"rows"`
}

// ─── Serializable Snapshot Models ────────────────────────────────────────────

// PgCompareColumnMeta stores full PostgreSQL column metadata for schema comparison & snapshots.
type PgCompareColumnMeta struct {
	Ordinal    int    `json:"ordinal"`
	Name       string `json:"name"`
	DataType   string `json:"dataType"`
	IsNullable bool   `json:"isNullable"`
	DefaultVal string `json:"defaultVal,omitempty"`
	Identity   string `json:"identity,omitempty"`  // "" | "a" (ALWAYS) | "d" (BY DEFAULT)
	Generated  string `json:"generated,omitempty"` // "" | "s" (STORED)
	Comment    string `json:"comment,omitempty"`
}

// PgCompareTableMeta stores table columns, comments, grants, and optional counts/hashes.
type PgCompareTableMeta struct {
	Schema     string                `json:"schema"`
	Name       string                `json:"name"`
	Kind       string                `json:"kind"` // "BASE TABLE" | "PARTITIONED TABLE" | "FOREIGN TABLE"
	Columns    []PgCompareColumnMeta `json:"columns"`
	RowCount   *int64                `json:"rowCount,omitempty"`
	DataHash   string                `json:"dataHash,omitempty"`
	HashNote   string                `json:"hashNote,omitempty"`
	Comment    string                `json:"comment,omitempty"`
	Grants     []string              `json:"grants,omitempty"` // deterministic sorted "grantee:PRIV1,PRIV2"
	Definition string                `json:"definition,omitempty"`
}

// PgCompareGenericObj stores metadata for indexes, constraints, views, routines, triggers, etc.
type PgCompareGenericObj struct {
	Key         string            `json:"key"`
	Category    string            `json:"category"`
	Schema      string            `json:"schema"`
	Name        string            `json:"name"`
	ParentTable string            `json:"parentTable,omitempty"`
	Definition  string            `json:"definition,omitempty"`
	Attrs       map[string]string `json:"attrs,omitempty"`
}

// PgMultiSnapshot holds a point-in-time structural snapshot of a PostgreSQL database.
type PgMultiSnapshot struct {
	Schemas    map[string]PgCompareGenericObj `json:"schemas"`
	Tables     map[string]PgCompareTableMeta  `json:"tables"`
	Indexes    map[string]PgCompareGenericObj `json:"indexes"`
	Constraint map[string]PgCompareGenericObj `json:"constraints"`
	Views      map[string]PgCompareGenericObj `json:"views"`
	MatViews   map[string]PgCompareGenericObj `json:"matViews"`
	Functions  map[string]PgCompareGenericObj `json:"functions"`
	Triggers   map[string]PgCompareGenericObj `json:"triggers"`
	Sequences  map[string]PgCompareGenericObj `json:"sequences"`
	Types      map[string]PgCompareGenericObj `json:"types"`
	Extensions map[string]PgCompareGenericObj `json:"extensions"`
	RLS        map[string]PgCompareGenericObj `json:"rls"`
}

type pgCompareColumnMeta = PgCompareColumnMeta
type pgCompareTableMeta = PgCompareTableMeta
type pgCompareGenericObj = PgCompareGenericObj
type pgMultiSnapshot = PgMultiSnapshot

// NewPgMultiSnapshot creates an initialized empty schema snapshot.
func NewPgMultiSnapshot() *PgMultiSnapshot {
	return &PgMultiSnapshot{
		Schemas:    make(map[string]PgCompareGenericObj),
		Tables:     make(map[string]PgCompareTableMeta),
		Indexes:    make(map[string]PgCompareGenericObj),
		Constraint: make(map[string]PgCompareGenericObj),
		Views:      make(map[string]PgCompareGenericObj),
		MatViews:   make(map[string]PgCompareGenericObj),
		Functions:  make(map[string]PgCompareGenericObj),
		Triggers:   make(map[string]PgCompareGenericObj),
		Sequences:  make(map[string]PgCompareGenericObj),
		Types:      make(map[string]PgCompareGenericObj),
		Extensions: make(map[string]PgCompareGenericObj),
		RLS:        make(map[string]PgCompareGenericObj),
	}
}

func newPgMultiSnapshot() *PgMultiSnapshot {
	return NewPgMultiSnapshot()
}

// ListPgDatabasesForConfig lists non-template PostgreSQL databases on a target host.
func ListPgDatabasesForConfig(ctx context.Context, cfg ConnectionConfig) ([]string, error) {
	cCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()

	db, tun, err := openTempPostgresForDiff(cCtx, cfg)
	if err != nil {
		return nil, err
	}
	defer func() {
		_ = db.Close()
		if tun != nil {
			tun.Close()
		}
	}()

	rows, err := db.QueryContext(cCtx, `
		SELECT datname
		FROM pg_database
		WHERE datistemplate = false
		  AND datallowconn = true
		ORDER BY datname;
	`)
	if err != nil {
		return nil, fmt.Errorf("list databases: %w", err)
	}
	defer rows.Close()

	var out []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err == nil && strings.TrimSpace(name) != "" {
			out = append(out, name)
		}
	}
	return out, nil
}

// LoadPgCompareScopeCatalog fetches the union of schemas and tables across all targets.
func LoadPgCompareScopeCatalog(ctx context.Context, targets []PgCompareResolvedTarget) (*PgCompareCatalogInfo, error) {
	info := &PgCompareCatalogInfo{
		Schemas:        []string{},
		TablesBySchema: make(map[string][]string),
		AllTables:      []string{},
		TargetErrors:   make(map[string]string),
	}
	if len(targets) == 0 {
		return info, nil
	}

	var mu sync.Mutex
	schemaSet := make(map[string]bool)
	tableSetBySchema := make(map[string]map[string]bool)

	var wg sync.WaitGroup
	for _, tgt := range targets {
		t := tgt
		wg.Add(1)
		go func() {
			defer wg.Done()
			if t.PreloadedSnapshot != nil {
				mu.Lock()
				for _, sc := range t.PreloadedSnapshot.Schemas {
					if sc.Schema != "" {
						schemaSet[sc.Schema] = true
					}
				}
				for _, tbl := range t.PreloadedSnapshot.Tables {
					schemaSet[tbl.Schema] = true
					if tableSetBySchema[tbl.Schema] == nil {
						tableSetBySchema[tbl.Schema] = make(map[string]bool)
					}
					tableSetBySchema[tbl.Schema][tbl.Name] = true
				}
				mu.Unlock()
				return
			}

			qCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
			defer cancel()

			db, tun, err := openTempPostgresForDiff(qCtx, t.Config)
			if err != nil {
				mu.Lock()
				info.TargetErrors[t.ID] = err.Error()
				mu.Unlock()
				return
			}
			defer func() {
				_ = db.Close()
				if tun != nil {
					tun.Close()
				}
			}()

			sRows, err := db.QueryContext(qCtx, `
				SELECT nspname
				FROM pg_namespace
				WHERE nspname NOT IN ('pg_catalog', 'information_schema')
				  AND nspname NOT LIKE 'pg_toast%'
				  AND nspname NOT LIKE 'pg_temp%'
				ORDER BY nspname;
			`)
			if err == nil {
				localSchemas := make([]string, 0, 16)
				for sRows.Next() {
					var ns string
					if sErr := sRows.Scan(&ns); sErr == nil && ns != "" {
						localSchemas = append(localSchemas, ns)
					}
				}
				_ = sRows.Close()

				mu.Lock()
				for _, ns := range localSchemas {
					schemaSet[ns] = true
				}
				mu.Unlock()
			}

			tRows, err := db.QueryContext(qCtx, `
				SELECT n.nspname, c.relname
				FROM pg_class c
				JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE c.relkind IN ('r', 'p', 'f')
				  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
				  AND n.nspname NOT LIKE 'pg_toast%'
				  AND n.nspname NOT LIKE 'pg_temp%'
				  AND NOT EXISTS (
				    SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid
				  )
				ORDER BY n.nspname, c.relname;
			`)
			if err != nil {
				mu.Lock()
				info.TargetErrors[t.ID] = err.Error()
				mu.Unlock()
				return
			}
			defer tRows.Close()

			var pairs [][2]string
			for tRows.Next() {
				var s, tbl string
				if err := tRows.Scan(&s, &tbl); err == nil {
					pairs = append(pairs, [2]string{s, tbl})
				}
			}

			mu.Lock()
			for _, p := range pairs {
				schemaSet[p[0]] = true
				if tableSetBySchema[p[0]] == nil {
					tableSetBySchema[p[0]] = make(map[string]bool)
				}
				tableSetBySchema[p[0]][p[1]] = true
			}
			mu.Unlock()
		}()
	}
	wg.Wait()

	for s := range schemaSet {
		info.Schemas = append(info.Schemas, s)
	}
	sort.Strings(info.Schemas)

	for s, tblMap := range tableSetBySchema {
		tbls := make([]string, 0, len(tblMap))
		for t := range tblMap {
			tbls = append(tbls, t)
			info.AllTables = append(info.AllTables, s+"."+t)
		}
		sort.Strings(tbls)
		info.TablesBySchema[s] = tbls
	}
	sort.Strings(info.AllTables)

	if len(info.TargetErrors) == 0 {
		info.TargetErrors = nil
	}
	return info, nil
}

// normalizeMultiCompareOptions applies sensible defaults when options are zeroed.
func normalizeMultiCompareOptions(opts PgMultiCompareOptions) PgMultiCompareOptions {
	switch strings.ToLower(strings.TrimSpace(opts.ScopeMode)) {
	case "schemas", "tables":
		opts.ScopeMode = strings.ToLower(strings.TrimSpace(opts.ScopeMode))
	default:
		opts.ScopeMode = "full"
	}
	switch strings.ToLower(strings.TrimSpace(opts.RowCountMode)) {
	case "estimate", "exact":
		opts.RowCountMode = strings.ToLower(strings.TrimSpace(opts.RowCountMode))
	default:
		opts.RowCountMode = "none"
	}
	// If user selected nothing in any category toggle, default core schema objects ON
	if !opts.IncludeTables && !opts.IncludeIndexes && !opts.IncludeConstraints &&
		!opts.IncludeViews && !opts.IncludeFunctions && !opts.IncludeTriggers &&
		!opts.IncludeSequences && !opts.IncludeTypes && !opts.IncludeExtensions && !opts.IncludeRLS {
		opts.IncludeTables = true
		opts.IncludeIndexes = true
		opts.IncludeConstraints = true
		opts.IncludeViews = true
		opts.IncludeFunctions = true
		opts.IncludeTriggers = true
		opts.IncludeSequences = true
		opts.IncludeTypes = true
	}
	return opts
}

func makeScopeMatchers(opts PgMultiCompareOptions) (schemaFilter map[string]bool, tableFilter map[string]bool) {
	if opts.ScopeMode == "schemas" && len(opts.Schemas) > 0 {
		schemaFilter = make(map[string]bool, len(opts.Schemas))
		for _, s := range opts.Schemas {
			if tr := strings.TrimSpace(s); tr != "" {
				schemaFilter[tr] = true
			}
		}
	}
	if opts.ScopeMode == "tables" {
		if len(opts.Tables) > 0 {
			tableFilter = make(map[string]bool, len(opts.Tables))
			schemaFilter = make(map[string]bool)
			for _, st := range opts.Tables {
				if tr := strings.TrimSpace(st); tr != "" {
					tableFilter[tr] = true
					s, _ := splitSchemaTable(tr)
					schemaFilter[s] = true
				}
			}
		} else if len(opts.Schemas) > 0 {
			schemaFilter = make(map[string]bool, len(opts.Schemas))
			for _, s := range opts.Schemas {
				if tr := strings.TrimSpace(s); tr != "" {
					schemaFilter[tr] = true
				}
			}
		}
	}
	return schemaFilter, tableFilter
}

func scopeAllowsSchema(schema string, schemaFilter map[string]bool) bool {
	if len(schemaFilter) == 0 {
		return true
	}
	return schemaFilter[schema]
}

func scopeAllowsTable(schema, table string, schemaFilter, tableFilter map[string]bool) bool {
	if len(tableFilter) > 0 {
		return tableFilter[schema+"."+table]
	}
	if len(schemaFilter) > 0 {
		return schemaFilter[schema]
	}
	return true
}

// CapturePgSchemaSnapshot captures a full structural schema snapshot (with estimate row counts
// and table privileges) for persistent Time-Travel Drift comparison.
func CapturePgSchemaSnapshot(ctx context.Context, cfg ConnectionConfig) (*PgMultiSnapshot, int, int, int, error) {
	cCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()

	db, tun, err := openTempPostgresForDiff(cCtx, cfg)
	if err != nil {
		return nil, 0, 0, 0, err
	}
	defer func() {
		_ = db.Close()
		if tun != nil {
			tun.Close()
		}
	}()

	fullOpts := PgMultiCompareOptions{
		ScopeMode:           "full",
		IncludeTables:       true,
		IncludeIndexes:      true,
		IncludeConstraints:  true,
		IncludeViews:        true,
		IncludeFunctions:    true,
		IncludeTriggers:     true,
		IncludeSequences:    true,
		IncludeTypes:        true,
		IncludeExtensions:   true,
		IncludeRLS:          true,
		IncludePrivileges:   true,
		RowCountMode:        "estimate",
		IgnoreComments:      false,
		IgnoreSequenceValue: false,
	}

	snap, err := snapshotPostgresMulti(cCtx, db, fullOpts)
	if err != nil {
		return nil, 0, 0, 0, err
	}

	schemaCount := len(snap.Schemas)
	tableCount := len(snap.Tables)
	objectCount := schemaCount + tableCount +
		len(snap.Indexes) + len(snap.Constraint) +
		len(snap.Views) + len(snap.MatViews) +
		len(snap.Functions) + len(snap.Triggers) +
		len(snap.Sequences) + len(snap.Types) +
		len(snap.Extensions) + len(snap.RLS)

	return snap, schemaCount, tableCount, objectCount, nil
}

// FilterPgMultiSnapshot scopes a preloaded snapshot in memory according to compare options.
func FilterPgMultiSnapshot(src *PgMultiSnapshot, opts PgMultiCompareOptions) *PgMultiSnapshot {
	if src == nil {
		return NewPgMultiSnapshot()
	}
	opts = normalizeMultiCompareOptions(opts)
	out := NewPgMultiSnapshot()
	schemaFilter, tableFilter := makeScopeMatchers(opts)

	if opts.ScopeMode != "tables" {
		for k, v := range src.Schemas {
			if scopeAllowsSchema(v.Schema, schemaFilter) {
				out.Schemas[k] = v
			}
		}
	}

	if opts.IncludeTables {
		for k, v := range src.Tables {
			if !scopeAllowsTable(v.Schema, v.Name, schemaFilter, tableFilter) {
				continue
			}
			copied := v
			if opts.RowCountMode == "none" {
				copied.RowCount = nil
			}
			out.Tables[k] = copied
		}
	}

	copyTableScoped := func(srcMap map[string]PgCompareGenericObj, dstMap map[string]PgCompareGenericObj, enabled bool) {
		if !enabled {
			return
		}
		for k, v := range srcMap {
			s, t := splitSchemaTable(v.ParentTable)
			if v.ParentTable == "" {
				s = v.Schema
				t = v.Name
			}
			if scopeAllowsTable(s, t, schemaFilter, tableFilter) {
				dstMap[k] = v
			}
		}
	}

	copySchemaScoped := func(srcMap map[string]PgCompareGenericObj, dstMap map[string]PgCompareGenericObj, enabled bool) {
		if !enabled || opts.ScopeMode == "tables" {
			return
		}
		for k, v := range srcMap {
			if scopeAllowsSchema(v.Schema, schemaFilter) {
				dstMap[k] = v
			}
		}
	}

	copyTableScoped(src.Indexes, out.Indexes, opts.IncludeIndexes)
	copyTableScoped(src.Constraint, out.Constraint, opts.IncludeConstraints)
	copyTableScoped(src.Triggers, out.Triggers, opts.IncludeTriggers)
	copyTableScoped(src.RLS, out.RLS, opts.IncludeRLS)

	copySchemaScoped(src.Views, out.Views, opts.IncludeViews)
	copySchemaScoped(src.MatViews, out.MatViews, opts.IncludeViews)
	copySchemaScoped(src.Functions, out.Functions, opts.IncludeFunctions)
	copySchemaScoped(src.Types, out.Types, opts.IncludeTypes)

	if opts.IncludeSequences && opts.ScopeMode != "tables" {
		for k, v := range src.Sequences {
			if !scopeAllowsSchema(v.Schema, schemaFilter) {
				continue
			}
			copied := v
			if opts.IgnoreSequenceValue && copied.Attrs != nil {
				attrsCopy := make(map[string]string, len(copied.Attrs))
				for ak, av := range copied.Attrs {
					if ak != "LastValue" {
						attrsCopy[ak] = av
					}
				}
				copied.Attrs = attrsCopy
			}
			out.Sequences[k] = copied
		}
	}

	if opts.IncludeExtensions && opts.ScopeMode == "full" {
		for k, v := range src.Extensions {
			out.Extensions[k] = v
		}
	}

	return out
}

// ComparePgDatabases concurrently inspects 2..N PostgreSQL databases and produces a
// unified Match / Mismatch matrix with diffs and per-target sync SQL.
func ComparePgDatabases(ctx context.Context, targets []PgCompareResolvedTarget, opts PgMultiCompareOptions) (*PgMultiCompareReport, error) {
	if len(targets) < 2 {
		return nil, fmt.Errorf("select at least 2 databases to compare")
	}
	opts = normalizeMultiCompareOptions(opts)

	started := time.Now()

	baselineIdx := 0
	for i, t := range targets {
		if t.IsBaseline {
			baselineIdx = i
			break
		}
	}
	baselineID := targets[baselineIdx].ID

	targetOrder := make([]PgCompareTargetInput, 0, len(targets))
	for i, t := range targets {
		item := t.PgCompareTargetInput
		item.IsBaseline = i == baselineIdx
		targetOrder = append(targetOrder, item)
	}

	var mu sync.Mutex
	snaps := make(map[string]*pgMultiSnapshot, len(targets))
	errs := make(map[string]error)
	durations := make(map[string]int64, len(targets))

	var wg sync.WaitGroup
	for _, tgt := range targets {
		t := tgt
		wg.Add(1)
		go func() {
			defer wg.Done()
			tStart := time.Now()

			if t.PreloadedSnapshot != nil {
				filtered := FilterPgMultiSnapshot(t.PreloadedSnapshot, opts)
				mu.Lock()
				snaps[t.ID] = filtered
				durations[t.ID] = time.Since(tStart).Milliseconds()
				mu.Unlock()
				return
			}

			tCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
			defer cancel()

			if strings.EqualFold(strings.TrimSpace(opts.ExecutionMode), "remote_ssh") {
				if sshClient, rHost, rPort, ok := GetClient().getActiveSSHTunnelForCompare(t); ok {
					snap, err := snapshotPostgresViaSSH(tCtx, sshClient, rHost, rPort, t.Config, opts)
					mu.Lock()
					if err != nil {
						errs[t.ID] = err
					} else {
						snaps[t.ID] = snap
					}
					durations[t.ID] = time.Since(tStart).Milliseconds()
					mu.Unlock()
					return
				}
			}

			db, tun, err := openTempPostgresForDiff(tCtx, t.Config)
			if err != nil {
				mu.Lock()
				errs[t.ID] = err
				durations[t.ID] = time.Since(tStart).Milliseconds()
				mu.Unlock()
				return
			}
			defer func() {
				_ = db.Close()
				if tun != nil {
					tun.Close()
				}
			}()

			snap, err := snapshotPostgresMulti(tCtx, db, opts)
			mu.Lock()
			if err != nil {
				errs[t.ID] = err
			} else {
				snaps[t.ID] = snap
			}
			durations[t.ID] = time.Since(tStart).Milliseconds()
			mu.Unlock()
		}()
	}
	wg.Wait()

	report := buildMultiCompareReport(baselineID, targetOrder, snaps, errs, durations, opts)
	report.DurationMs = time.Since(started).Milliseconds()
	return report, nil
}

func snapshotPostgresMulti(ctx context.Context, db *sql.DB, opts PgMultiCompareOptions) (*pgMultiSnapshot, error) {
	snap := newPgMultiSnapshot()
	schemaFilter, tableFilter := makeScopeMatchers(opts)

	// 1. Schemas (always inspected when full or schema-scoped to catch missing schemas cleanly)
	if opts.ScopeMode != "tables" {
		sRows, err := db.QueryContext(ctx, `
			SELECT n.nspname, pg_get_userbyid(n.nspowner)
			FROM pg_namespace n
			WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
			  AND n.nspname NOT LIKE 'pg_toast%'
			  AND n.nspname NOT LIKE 'pg_temp%'
			ORDER BY n.nspname;
		`)
		if err != nil {
			return nil, fmt.Errorf("query schemas: %w", err)
		}
		for sRows.Next() {
			var ns, owner string
			if err := sRows.Scan(&ns, &owner); err != nil {
				continue
			}
			if !scopeAllowsSchema(ns, schemaFilter) {
				continue
			}
			snap.Schemas[ns] = pgCompareGenericObj{
				Key:        "schema:" + ns,
				Category:   "schema",
				Schema:     ns,
				Name:       ns,
				Definition: fmt.Sprintf("CREATE SCHEMA IF NOT EXISTS %s;", quoteIdentPG(ns)),
				Attrs:      map[string]string{"Schema": ns},
			}
		}
		_ = sRows.Close()
	}

	// 2. Tables & Columns
	if opts.IncludeTables {
		tRows, err := db.QueryContext(ctx, `
			SELECT
				n.nspname,
				c.relname,
				CASE c.relkind
					WHEN 'p' THEN 'PARTITIONED TABLE'
					WHEN 'f' THEN 'FOREIGN TABLE'
					ELSE 'BASE TABLE'
				END AS table_kind,
				COALESCE(c.reltuples::bigint, 0) AS est_rows,
				COALESCE(obj_description(c.oid, 'pg_class'), '') AS tbl_comment,
				COALESCE(a.attnum, 0),
				COALESCE(a.attname, ''),
				COALESCE(format_type(a.atttypid, a.atttypmod), ''),
				COALESCE(NOT a.attnotnull, true) AS is_nullable,
				COALESCE(pg_get_expr(ad.adbin, ad.adrelid), '') AS default_val,
				COALESCE(a.attidentity::text, ''),
				COALESCE(a.attgenerated::text, ''),
				COALESCE(col_description(c.oid, a.attnum), '') AS col_comment
			FROM pg_class c
			JOIN pg_namespace n ON n.oid = c.relnamespace
			LEFT JOIN pg_attribute a
			  ON a.attrelid = c.oid
			 AND a.attnum > 0
			 AND NOT a.attisdropped
			LEFT JOIN pg_attrdef ad
			  ON ad.adrelid = a.attrelid
			 AND ad.adnum = a.attnum
			WHERE c.relkind IN ('r', 'p', 'f')
			  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
			  AND n.nspname NOT LIKE 'pg_toast%'
			  AND n.nspname NOT LIKE 'pg_temp%'
			  AND NOT EXISTS (
			    SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid
			  )
			ORDER BY n.nspname, c.relname, a.attnum;
		`)
		if err != nil {
			return nil, fmt.Errorf("query tables/columns: %w", err)
		}
		tableOrder := make([]string, 0, 64)
		for tRows.Next() {
			var schema, table, kind, tblComment, colName, dataType, defVal, identity, generated, colComment string
			var estRows, attNum int64
			var isNullable bool
			if err := tRows.Scan(
				&schema, &table, &kind, &estRows, &tblComment, &attNum,
				&colName, &dataType, &isNullable, &defVal, &identity, &generated, &colComment,
			); err != nil {
				continue
			}
			if !scopeAllowsTable(schema, table, schemaFilter, tableFilter) {
				continue
			}
			key := schema + "." + table
			meta, exists := snap.Tables[key]
			if !exists {
				var rcPtr *int64
				if opts.RowCountMode == "estimate" {
					v := estRows
					if v < 0 {
						v = 0
					}
					rcPtr = &v
				}
				meta = pgCompareTableMeta{
					Schema:   schema,
					Name:     table,
					Kind:     kind,
					Columns:  []pgCompareColumnMeta{},
					RowCount: rcPtr,
					Comment:  strings.TrimSpace(tblComment),
				}
				tableOrder = append(tableOrder, key)
			}
			if colName != "" && attNum > 0 {
				meta.Columns = append(meta.Columns, pgCompareColumnMeta{
					Ordinal:    int(attNum),
					Name:       colName,
					DataType:   dataType,
					IsNullable: isNullable,
					DefaultVal: defVal,
					Identity:   strings.TrimSpace(identity),
					Generated:  strings.TrimSpace(generated),
					Comment:    strings.TrimSpace(colComment),
				})
			}
			snap.Tables[key] = meta
		}
		_ = tRows.Close()

		// Optional Table Grants / Privileges
		if opts.IncludePrivileges {
			gRows, gErr := db.QueryContext(ctx, `
				SELECT table_schema, table_name, grantee, privilege_type
				FROM information_schema.role_table_grants
				WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
				  AND table_schema NOT LIKE 'pg_toast%'
				ORDER BY table_schema, table_name, grantee, privilege_type;
			`)
			if gErr == nil {
				grantsByTable := make(map[string]map[string][]string)
				for gRows.Next() {
					var s, t, grantee, priv string
					if err := gRows.Scan(&s, &t, &grantee, &priv); err != nil {
						continue
					}
					if !scopeAllowsTable(s, t, schemaFilter, tableFilter) {
						continue
					}
					k := s + "." + t
					if grantsByTable[k] == nil {
						grantsByTable[k] = make(map[string][]string)
					}
					grantsByTable[k][grantee] = append(grantsByTable[k][grantee], priv)
				}
				_ = gRows.Close()
				for k, byGrantee := range grantsByTable {
					meta, ok := snap.Tables[k]
					if !ok {
						continue
					}
					grantees := make([]string, 0, len(byGrantee))
					for g := range byGrantee {
						grantees = append(grantees, g)
					}
					sort.Strings(grantees)
					grantList := make([]string, 0, len(grantees))
					for _, g := range grantees {
						privs := byGrantee[g]
						sort.Strings(privs)
						grantList = append(grantList, fmt.Sprintf("%s:%s", g, strings.Join(privs, ",")))
					}
					meta.Grants = grantList
					snap.Tables[k] = meta
				}
			}
		}

		// Optional Exact Row Count (sequential UNION ALL batches OR parallel multi-worker batches per DB)
		if opts.RowCountMode == "exact" && len(tableOrder) > 0 {
			workers := opts.RowCountWorkers
			if workers > 8 {
				workers = 8
			}
			if workers <= 1 || len(tableOrder) <= 1 {
				const chunkSize = 50
				for i := 0; i < len(tableOrder); i += chunkSize {
					end := i + chunkSize
					if end > len(tableOrder) {
						end = len(tableOrder)
					}
					chunk := tableOrder[i:end]
					parts := make([]string, len(chunk))
					for idx, key := range chunk {
						meta := snap.Tables[key]
						qTbl := qualifyTablePG(meta.Schema, meta.Name)
						parts[idx] = fmt.Sprintf("SELECT %s AS tbl, COUNT(*)::bigint AS cnt FROM %s", quoteLitPG(key), qTbl)
					}
					cCtx, cCancel := context.WithTimeout(ctx, 20*time.Second)
					rows, bErr := db.QueryContext(cCtx, strings.Join(parts, " UNION ALL "))
					if bErr == nil {
						for rows.Next() {
							var k string
							var cnt int64
							if err := rows.Scan(&k, &cnt); err == nil {
								if meta, ok := snap.Tables[k]; ok {
									v := cnt
									meta.RowCount = &v
									snap.Tables[k] = meta
								}
							}
						}
						_ = rows.Close()
						cCancel()
					} else {
						cCancel()
						for _, key := range chunk {
							meta := snap.Tables[key]
							qTbl := qualifyTablePG(meta.Schema, meta.Name)
							sCtx, sCancel := context.WithTimeout(ctx, 8*time.Second)
							var cnt int64
							if err := db.QueryRowContext(sCtx, fmt.Sprintf("SELECT COUNT(*) FROM %s;", qTbl)).Scan(&cnt); err == nil {
								v := cnt
								meta.RowCount = &v
								snap.Tables[key] = meta
							}
							sCancel()
						}
					}
				}
			} else {
				if workers > len(tableOrder) {
					workers = len(tableOrder)
				}
				db.SetMaxOpenConns(workers + 2)
				// Divide into smaller UNION ALL batches so multiple PG workers count concurrently
				numBatches := workers
				if len(tableOrder) >= workers*4 {
					numBatches = workers * 2
				}
				batches := make([][]string, 0, numBatches)
				for b := 0; b < numBatches; b++ {
					start := (b * len(tableOrder)) / numBatches
					end := ((b + 1) * len(tableOrder)) / numBatches
					if end > start {
						batches = append(batches, tableOrder[start:end])
					}
				}
				batchCh := make(chan []string, len(batches))
				for _, b := range batches {
					batchCh <- b
				}
				close(batchCh)

				var rcMu sync.Mutex
				var rcWg sync.WaitGroup
				for w := 0; w < workers; w++ {
					rcWg.Add(1)
					go func() {
						defer rcWg.Done()
						for chunk := range batchCh {
							parts := make([]string, len(chunk))
							for idx, key := range chunk {
								rcMu.Lock()
								meta := snap.Tables[key]
								rcMu.Unlock()
								qTbl := qualifyTablePG(meta.Schema, meta.Name)
								parts[idx] = fmt.Sprintf("SELECT %s AS tbl, COUNT(*)::bigint AS cnt FROM %s", quoteLitPG(key), qTbl)
							}
							cCtx, cCancel := context.WithTimeout(ctx, 20*time.Second)
							rows, bErr := db.QueryContext(cCtx, strings.Join(parts, " UNION ALL "))
							if bErr == nil {
								updates := map[string]int64{}
								for rows.Next() {
									var k string
									var cnt int64
									if err := rows.Scan(&k, &cnt); err == nil {
										updates[k] = cnt
									}
								}
								_ = rows.Close()
								cCancel()
								rcMu.Lock()
								for k, cnt := range updates {
									if meta, ok := snap.Tables[k]; ok {
										v := cnt
										meta.RowCount = &v
										snap.Tables[k] = meta
									}
								}
								rcMu.Unlock()
							} else {
								cCancel()
								for _, key := range chunk {
									rcMu.Lock()
									meta := snap.Tables[key]
									rcMu.Unlock()
									qTbl := qualifyTablePG(meta.Schema, meta.Name)
									sCtx, sCancel := context.WithTimeout(ctx, 8*time.Second)
									var cnt int64
									if err := db.QueryRowContext(sCtx, fmt.Sprintf("SELECT COUNT(*) FROM %s;", qTbl)).Scan(&cnt); err == nil {
										v := cnt
										rcMu.Lock()
										if cur, ok := snap.Tables[key]; ok {
											cur.RowCount = &v
											snap.Tables[key] = cur
										}
										rcMu.Unlock()
									}
									sCancel()
								}
							}
						}
					}()
				}
				rcWg.Wait()
			}
		}

		// Optional Data Checksum & Table DDL
		checksumEligible := opts.IncludeDataChecksum && (opts.ScopeMode == "tables" || len(tableOrder) <= 25)
		for _, key := range tableOrder {
			meta := snap.Tables[key]
			qTbl := qualifyTablePG(meta.Schema, meta.Name)
			if checksumEligible {
				hCtx, hCancel := context.WithTimeout(ctx, 10*time.Second)
				var hash sql.NullString
				// Order-independent deterministic checksum across rows
				err := db.QueryRowContext(
					hCtx,
					fmt.Sprintf("SELECT COALESCE(md5(string_agg(md5(t::text), '' ORDER BY md5(t::text))), 'EMPTY') FROM %s t;", qTbl),
				).Scan(&hash)
				hCancel()
				if err == nil && hash.Valid {
					meta.DataHash = hash.String
				} else if err != nil {
					meta.HashNote = "checksum timed out / skipped"
				}
			}
			meta.Definition = buildMultiTableCreateSQL(meta)
			snap.Tables[key] = meta
		}
	}

	// 3. Indexes
	if opts.IncludeIndexes {
		iRows, err := db.QueryContext(ctx, `
			SELECT schemaname, tablename, indexname, indexdef
			FROM pg_indexes
			WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
			  AND schemaname NOT LIKE 'pg_toast%'
			ORDER BY schemaname, tablename, indexname;
		`)
		if err != nil {
			return nil, fmt.Errorf("query indexes: %w", err)
		}
		for iRows.Next() {
			var s, t, n, d string
			if err := iRows.Scan(&s, &t, &n, &d); err != nil {
				continue
			}
			if !scopeAllowsTable(s, t, schemaFilter, tableFilter) {
				continue
			}
			key := s + "." + t + "." + n
			snap.Indexes[key] = pgCompareGenericObj{
				Key:         "index:" + key,
				Category:    "index",
				Schema:      s,
				Name:        n,
				ParentTable: s + "." + t,
				Definition:  d,
				Attrs: map[string]string{
					"Table":      s + "." + t,
					"Definition": d,
				},
			}
		}
		_ = iRows.Close()
	}

	// 4. Constraints (PK, UNIQUE, FK, CHECK, EXCLUDE)
	if opts.IncludeConstraints {
		cRows, err := db.QueryContext(ctx, `
			SELECT n.nspname, cls.relname, c.conname, c.contype::text, pg_get_constraintdef(c.oid, true)
			FROM pg_constraint c
			JOIN pg_class cls ON cls.oid = c.conrelid
			JOIN pg_namespace n ON n.oid = cls.relnamespace
			WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
			  AND n.nspname NOT LIKE 'pg_toast%'
			  AND c.contype IN ('p', 'u', 'f', 'c', 'x')
			ORDER BY n.nspname, cls.relname, c.conname;
		`)
		if err != nil {
			return nil, fmt.Errorf("query constraints: %w", err)
		}
		for cRows.Next() {
			var s, t, n, tp, d string
			if err := cRows.Scan(&s, &t, &n, &tp, &d); err != nil {
				continue
			}
			if !scopeAllowsTable(s, t, schemaFilter, tableFilter) {
				continue
			}
			kindLabel := map[string]string{
				"p": "PRIMARY KEY",
				"u": "UNIQUE",
				"f": "FOREIGN KEY",
				"c": "CHECK",
				"x": "EXCLUDE",
			}[tp]
			if kindLabel == "" {
				kindLabel = tp
			}
			key := s + "." + t + "." + n
			snap.Constraint[key] = pgCompareGenericObj{
				Key:         "constraint:" + key,
				Category:    "constraint",
				Schema:      s,
				Name:        n,
				ParentTable: s + "." + t,
				Definition:  fmt.Sprintf("ALTER TABLE %s ADD CONSTRAINT %s %s;", qualifyTablePG(s, t), quoteIdentPG(n), d),
				Attrs: map[string]string{
					"Table":      s + "." + t,
					"Type":       kindLabel,
					"Definition": d,
				},
			}
		}
		_ = cRows.Close()
	}

	// 5. Views & Materialized Views
	if opts.IncludeViews && opts.ScopeMode != "tables" {
		vRows, err := db.QueryContext(ctx, `
			SELECT schemaname, viewname, COALESCE(definition, '')
			FROM pg_views
			WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
			  AND schemaname NOT LIKE 'pg_toast%'
			ORDER BY schemaname, viewname;
		`)
		if err != nil {
			return nil, fmt.Errorf("query views: %w", err)
		}
		for vRows.Next() {
			var s, n, d string
			if err := vRows.Scan(&s, &n, &d); err != nil {
				continue
			}
			if !scopeAllowsSchema(s, schemaFilter) {
				continue
			}
			key := s + "." + n
			fullDef := fmt.Sprintf("CREATE OR REPLACE VIEW %s AS\n%s", qualifyTablePG(s, n), strings.TrimSpace(d))
			if !strings.HasSuffix(fullDef, ";") {
				fullDef += ";"
			}
			snap.Views[key] = pgCompareGenericObj{
				Key:        "view:" + key,
				Category:   "view",
				Schema:     s,
				Name:       n,
				Definition: fullDef,
				Attrs: map[string]string{
					"Schema":     s,
					"Definition": strings.TrimSpace(d),
				},
			}
		}
		_ = vRows.Close()

		mvRows, err := db.QueryContext(ctx, `
			SELECT schemaname, matviewname, ispopulated, COALESCE(definition, '')
			FROM pg_matviews
			WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
			  AND schemaname NOT LIKE 'pg_toast%'
			ORDER BY schemaname, matviewname;
		`)
		if err == nil {
			for mvRows.Next() {
				var s, n, d string
				var populated bool
				if err := mvRows.Scan(&s, &n, &populated, &d); err != nil {
					continue
				}
				if !scopeAllowsSchema(s, schemaFilter) {
					continue
				}
				key := s + "." + n
				defClean := strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(d), ";"))
				fullDef := fmt.Sprintf("CREATE MATERIALIZED VIEW IF NOT EXISTS %s AS\n%s;", qualifyTablePG(s, n), defClean)
				snap.MatViews[key] = pgCompareGenericObj{
					Key:        "matview:" + key,
					Category:   "matview",
					Schema:     s,
					Name:       n,
					Definition: fullDef,
					Attrs: map[string]string{
						"Schema":     s,
						"Populated":  fmt.Sprintf("%t", populated),
						"Definition": defClean,
					},
				}
			}
			_ = mvRows.Close()
		}
	}

	// 6. Functions & Procedures (overload-safe key with identity arguments)
	if opts.IncludeFunctions && opts.ScopeMode != "tables" {
		fRows, err := db.QueryContext(ctx, `
			SELECT
				n.nspname,
				p.proname,
				pg_get_function_identity_arguments(p.oid) AS args,
				CASE p.prokind
					WHEN 'p' THEN 'PROCEDURE'
					WHEN 'w' THEN 'WINDOW'
					ELSE 'FUNCTION'
				END AS kind,
				l.lanname,
				CASE WHEN p.prosecdef THEN 'DEFINER' ELSE 'INVOKER' END AS sec_type,
				COALESCE(pg_get_functiondef(p.oid), '') AS func_def
			FROM pg_proc p
			JOIN pg_namespace n ON n.oid = p.pronamespace
			JOIN pg_language l ON l.oid = p.prolang
			WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
			  AND n.nspname NOT LIKE 'pg_toast%'
			  AND p.prokind IN ('f', 'p', 'w')
			  AND NOT EXISTS (
			    SELECT 1 FROM pg_depend dep
			    WHERE dep.classid = 'pg_proc'::regclass
			      AND dep.objid = p.oid
			      AND dep.deptype = 'e'
			  )
			ORDER BY n.nspname, p.proname, args;
		`)
		if err == nil {
			for fRows.Next() {
				var s, n, args, kind, lang, secType, def string
				if err := fRows.Scan(&s, &n, &args, &kind, &lang, &secType, &def); err != nil {
					continue
				}
				if !scopeAllowsSchema(s, schemaFilter) {
					continue
				}
				sig := fmt.Sprintf("%s(%s)", n, args)
				key := s + "." + sig
				snap.Functions[key] = pgCompareGenericObj{
					Key:        "function:" + key,
					Category:   "function",
					Schema:     s,
					Name:       sig,
					Definition: strings.TrimSpace(def),
					Attrs: map[string]string{
						"Kind":     kind,
						"Language": lang,
						"Security": secType,
					},
				}
			}
			_ = fRows.Close()
		}
	}

	// 7. Triggers
	if opts.IncludeTriggers {
		trRows, err := db.QueryContext(ctx, `
			SELECT
				n.nspname,
				c.relname,
				t.tgname,
				t.tgenabled::text,
				pg_get_triggerdef(t.oid, true)
			FROM pg_trigger t
			JOIN pg_class c ON c.oid = t.tgrelid
			JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE NOT t.tgisinternal
			  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
			  AND n.nspname NOT LIKE 'pg_toast%'
			ORDER BY n.nspname, c.relname, t.tgname;
		`)
		if err == nil {
			for trRows.Next() {
				var s, tbl, n, enabled, def string
				if err := trRows.Scan(&s, &tbl, &n, &enabled, &def); err != nil {
					continue
				}
				if !scopeAllowsTable(s, tbl, schemaFilter, tableFilter) {
					continue
				}
				key := s + "." + tbl + "." + n
				snap.Triggers[key] = pgCompareGenericObj{
					Key:         "trigger:" + key,
					Category:    "trigger",
					Schema:      s,
					Name:        n,
					ParentTable: s + "." + tbl,
					Definition:  strings.TrimSpace(def) + ";",
					Attrs: map[string]string{
						"Table":   s + "." + tbl,
						"Enabled": enabled,
					},
				}
			}
			_ = trRows.Close()
		}
	}

	// 8. Sequences
	if opts.IncludeSequences && opts.ScopeMode != "tables" {
		seqRows, err := db.QueryContext(ctx, `
			SELECT
				schemaname,
				sequencename,
				data_type::text,
				start_value::text,
				min_value::text,
				max_value::text,
				increment_by::text,
				cycle::text,
				cache_size::text,
				COALESCE(last_value::text, 'NULL')
			FROM pg_sequences
			WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
			  AND schemaname NOT LIKE 'pg_toast%'
			ORDER BY schemaname, sequencename;
		`)
		if err == nil {
			for seqRows.Next() {
				var s, n, dt, startV, minV, maxV, incV, cyc, cacheSz, lastV string
				if err := seqRows.Scan(&s, &n, &dt, &startV, &minV, &maxV, &incV, &cyc, &cacheSz, &lastV); err != nil {
					continue
				}
				if !scopeAllowsSchema(s, schemaFilter) {
					continue
				}
				key := s + "." + n
				cycleClause := "NO CYCLE"
				if cyc == "true" || cyc == "t" {
					cycleClause = "CYCLE"
				}
				def := fmt.Sprintf(
					"CREATE SEQUENCE IF NOT EXISTS %s AS %s INCREMENT BY %s MINVALUE %s MAXVALUE %s START %s CACHE %s %s;",
					qualifyTablePG(s, n), dt, incV, minV, maxV, startV, cacheSz, cycleClause,
				)
				attrs := map[string]string{
					"Type":      dt,
					"Increment": incV,
					"Start":     startV,
					"Min/Max":   minV + " .. " + maxV,
					"Cycle":     cyc,
					"Cache":     cacheSz,
				}
				if !opts.IgnoreSequenceValue {
					attrs["LastValue"] = lastV
				}
				snap.Sequences[key] = pgCompareGenericObj{
					Key:        "sequence:" + key,
					Category:   "sequence",
					Schema:     s,
					Name:       n,
					Definition: def,
					Attrs:      attrs,
				}
			}
			_ = seqRows.Close()
		}
	}

	// 9. Custom Types & Enums
	if opts.IncludeTypes && opts.ScopeMode != "tables" {
		tyRows, err := db.QueryContext(ctx, `
			SELECT
				n.nspname,
				t.typname,
				CASE t.typtype
					WHEN 'e' THEN 'ENUM'
					WHEN 'c' THEN 'COMPOSITE'
					WHEN 'd' THEN 'DOMAIN'
					WHEN 'r' THEN 'RANGE'
					ELSE t.typtype::text
				END AS kind,
				COALESCE((
					SELECT string_agg(quote_literal(e.enumlabel), ', ' ORDER BY e.enumsortorder)
					FROM pg_enum e
					WHERE e.enumtypid = t.oid
				), '') AS enum_vals
			FROM pg_type t
			JOIN pg_namespace n ON n.oid = t.typnamespace
			WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
			  AND n.nspname NOT LIKE 'pg_toast%'
			  AND t.typtype IN ('e', 'd', 'r')
			  AND NOT EXISTS (
			    SELECT 1 FROM pg_depend dep
			    WHERE dep.classid = 'pg_type'::regclass
			      AND dep.objid = t.oid
			      AND dep.deptype = 'e'
			  )
			ORDER BY n.nspname, t.typname;
		`)
		if err == nil {
			for tyRows.Next() {
				var s, n, kind, enumVals string
				if err := tyRows.Scan(&s, &n, &kind, &enumVals); err != nil {
					continue
				}
				if !scopeAllowsSchema(s, schemaFilter) {
					continue
				}
				key := s + "." + n
				def := fmt.Sprintf("-- %s type %s", kind, qualifyTablePG(s, n))
				if kind == "ENUM" && enumVals != "" {
					def = fmt.Sprintf("CREATE TYPE %s AS ENUM (%s);", qualifyTablePG(s, n), enumVals)
				}
				snap.Types[key] = pgCompareGenericObj{
					Key:        "type:" + key,
					Category:   "type",
					Schema:     s,
					Name:       n,
					Definition: def,
					Attrs: map[string]string{
						"Kind":   kind,
						"Values": enumVals,
					},
				}
			}
			_ = tyRows.Close()
		}
	}

	// 10. Extensions (database-wide)
	if opts.IncludeExtensions && opts.ScopeMode == "full" {
		exRows, err := db.QueryContext(ctx, `
			SELECT e.extname, n.nspname, e.extversion
			FROM pg_extension e
			JOIN pg_namespace n ON n.oid = e.extnamespace
			ORDER BY e.extname;
		`)
		if err == nil {
			for exRows.Next() {
				var n, s, ver string
				if err := exRows.Scan(&n, &s, &ver); err != nil {
					continue
				}
				snap.Extensions[n] = pgCompareGenericObj{
					Key:        "extension:" + n,
					Category:   "extension",
					Schema:     s,
					Name:       n,
					Definition: fmt.Sprintf("CREATE EXTENSION IF NOT EXISTS %s WITH SCHEMA %s;", quoteIdentPG(n), quoteIdentPG(s)),
					Attrs: map[string]string{
						"Schema":  s,
						"Version": ver,
					},
				}
			}
			_ = exRows.Close()
		}
	}

	// 11. RLS Policies & Table Flags
	if opts.IncludeRLS {
		rRows, err := db.QueryContext(ctx, `
			SELECT
				n.nspname,
				c.relname,
				p.polname,
				CASE p.polcmd
					WHEN 'r' THEN 'SELECT'
					WHEN 'a' THEN 'INSERT'
					WHEN 'w' THEN 'UPDATE'
					WHEN 'd' THEN 'DELETE'
					ELSE 'ALL'
				END AS cmd,
				p.polpermissive,
				COALESCE(ARRAY_TO_STRING(ARRAY(
					SELECT CASE WHEN r = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(r) END
					FROM unnest(p.polroles) r
				), ', '), 'PUBLIC'),
				COALESCE(pg_get_expr(p.polqual, p.polrelid), ''),
				COALESCE(pg_get_expr(p.polwithcheck, p.polrelid), '')
			FROM pg_policy p
			JOIN pg_class c ON c.oid = p.polrelid
			JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
			ORDER BY n.nspname, c.relname, p.polname;
		`)
		if err == nil {
			for rRows.Next() {
				var s, tbl, pol, cmd, roles, usingExpr, checkExpr string
				var permissive bool
				if err := rRows.Scan(&s, &tbl, &pol, &cmd, &permissive, &roles, &usingExpr, &checkExpr); err != nil {
					continue
				}
				if !scopeAllowsTable(s, tbl, schemaFilter, tableFilter) {
					continue
				}
				key := s + "." + tbl + "." + pol
				permWord := "PERMISSIVE"
				if !permissive {
					permWord = "RESTRICTIVE"
				}
				var sb strings.Builder
				sb.WriteString(fmt.Sprintf("CREATE POLICY %s ON %s AS %s FOR %s TO %s",
					quoteIdentPG(pol), qualifyTablePG(s, tbl), permWord, cmd, roles))
				if usingExpr != "" {
					sb.WriteString(fmt.Sprintf(" USING (%s)", usingExpr))
				}
				if checkExpr != "" {
					sb.WriteString(fmt.Sprintf(" WITH CHECK (%s)", checkExpr))
				}
				sb.WriteString(";")

				snap.RLS[key] = pgCompareGenericObj{
					Key:         "rls:" + key,
					Category:    "rls",
					Schema:      s,
					Name:        pol,
					ParentTable: s + "." + tbl,
					Definition:  sb.String(),
					Attrs: map[string]string{
						"Table":      s + "." + tbl,
						"Command":    cmd,
						"Permissive": permWord,
						"Roles":      roles,
						"USING":      usingExpr,
						"WITH CHECK": checkExpr,
					},
				}
			}
			_ = rRows.Close()
		}
	}

	return snap, nil
}

func formatMultiColumnDef(c pgCompareColumnMeta) string {
	var b strings.Builder
	b.WriteString(c.DataType)
	if !c.IsNullable {
		b.WriteString(" NOT NULL")
	} else {
		b.WriteString(" NULL")
	}
	if c.Identity == "a" {
		b.WriteString(" GENERATED ALWAYS AS IDENTITY")
	} else if c.Identity == "d" {
		b.WriteString(" GENERATED BY DEFAULT AS IDENTITY")
	} else if c.Generated == "s" && c.DefaultVal != "" {
		b.WriteString(" GENERATED ALWAYS AS (" + c.DefaultVal + ") STORED")
	} else if c.DefaultVal != "" {
		b.WriteString(" DEFAULT " + c.DefaultVal)
	}
	return b.String()
}

func formatMultiColumnCreateLine(c pgCompareColumnMeta) string {
	var b strings.Builder
	b.WriteString(quoteIdentPG(c.Name))
	b.WriteString(" ")
	b.WriteString(c.DataType)
	if !c.IsNullable {
		b.WriteString(" NOT NULL")
	}
	if c.Identity == "a" {
		b.WriteString(" GENERATED ALWAYS AS IDENTITY")
	} else if c.Identity == "d" {
		b.WriteString(" GENERATED BY DEFAULT AS IDENTITY")
	} else if c.Generated == "s" && c.DefaultVal != "" {
		b.WriteString(" GENERATED ALWAYS AS (" + c.DefaultVal + ") STORED")
	} else if c.DefaultVal != "" {
		b.WriteString(" DEFAULT " + c.DefaultVal)
	}
	return b.String()
}

func buildMultiTableCreateSQL(meta pgCompareTableMeta) string {
	var colLines []string
	for _, c := range meta.Columns {
		colLines = append(colLines, "    "+formatMultiColumnCreateLine(c))
	}
	return fmt.Sprintf("CREATE TABLE IF NOT EXISTS %s (\n%s\n);", qualifyTablePG(meta.Schema, meta.Name), strings.Join(colLines, ",\n"))
}

func normalizeCompareText(s string, ignoreWS bool) string {
	if !ignoreWS {
		return strings.TrimSpace(s)
	}
	fields := strings.Fields(s)
	return strings.Join(fields, " ")
}

type syncSqlItem struct {
	Category   string
	SQL        string
	IsBreaking bool
}

func higherRiskLevel(a, b string) string {
	rank := func(r string) int {
		switch r {
		case "breaking":
			return 3
		case "caution":
			return 2
		case "safe":
			return 1
		default:
			return 0
		}
	}
	if rank(b) > rank(a) {
		return b
	}
	return a
}

func quoteLitPG(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

func makeIndexConcurrentSQL(def string) string {
	trimmed := strings.TrimSpace(def)
	if trimmed == "" {
		return ""
	}
	upper := strings.ToUpper(trimmed)
	if !strings.Contains(upper, "CONCURRENTLY") {
		if strings.HasPrefix(upper, "CREATE UNIQUE INDEX ") {
			trimmed = "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS " + strings.TrimSpace(trimmed[len("CREATE UNIQUE INDEX "):])
		} else if strings.HasPrefix(upper, "CREATE INDEX ") {
			trimmed = "CREATE INDEX CONCURRENTLY IF NOT EXISTS " + strings.TrimSpace(trimmed[len("CREATE INDEX "):])
		}
	}
	return ensureSemicolon(trimmed)
}

func formatConcreteDiffList(items []string, fallback string) string {
	if len(items) == 0 {
		return fallback
	}
	if len(items) <= 3 {
		return strings.Join(items, "; ")
	}
	return fmt.Sprintf("%s; +%d more", strings.Join(items[:3], "; "), len(items)-3)
}

func buildDependencyOrderedSyncSQL(
	baselineLabel, scopeMode, targetLabel, targetDb string,
	items []syncSqlItem,
) string {
	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("-- ============================================================\n"))
	sb.WriteString(fmt.Sprintf("-- PlanIQ Dependency-Ordered Sync SQL\n"))
	sb.WriteString(fmt.Sprintf("-- Direction : Baseline %s -> Target %s (%s)\n", baselineLabel, targetLabel, targetDb))
	sb.WriteString(fmt.Sprintf("-- Scope     : %s\n", scopeMode))
	sb.WriteString(fmt.Sprintf("-- ============================================================\n\n"))

	if len(items) == 0 {
		sb.WriteString("-- Target matches baseline cleanly for all compared objects.\n")
		return sb.String()
	}

	var txPhases [11][]string
	var concurrentIndexes []string
	var breakingItems []string

	for _, it := range items {
		sqlTxt := strings.TrimSpace(it.SQL)
		if sqlTxt == "" {
			continue
		}
		if it.IsBreaking {
			breakingItems = append(breakingItems, sqlTxt)
			continue
		}
		switch it.Category {
		case "extension":
			txPhases[0] = append(txPhases[0], sqlTxt)
		case "schema":
			txPhases[1] = append(txPhases[1], sqlTxt)
		case "type":
			txPhases[2] = append(txPhases[2], sqlTxt)
		case "sequence":
			txPhases[3] = append(txPhases[3], sqlTxt)
		case "table":
			txPhases[4] = append(txPhases[4], sqlTxt)
		case "constraint":
			if strings.Contains(strings.ToUpper(sqlTxt), "FOREIGN KEY") {
				txPhases[6] = append(txPhases[6], sqlTxt)
			} else {
				txPhases[5] = append(txPhases[5], sqlTxt)
			}
		case "view", "matview":
			txPhases[7] = append(txPhases[7], sqlTxt)
		case "function":
			txPhases[8] = append(txPhases[8], sqlTxt)
		case "trigger":
			txPhases[9] = append(txPhases[9], sqlTxt)
		case "rls":
			txPhases[10] = append(txPhases[10], sqlTxt)
		case "index":
			if strings.Contains(strings.ToUpper(sqlTxt), "CONCURRENTLY") {
				concurrentIndexes = append(concurrentIndexes, sqlTxt)
			} else {
				txPhases[6] = append(txPhases[6], sqlTxt)
			}
		default:
			txPhases[4] = append(txPhases[4], sqlTxt)
		}
	}

	phaseLabels := [11]string{
		"1. Extensions",
		"2. Schemas",
		"3. Custom Types & Enums",
		"4. Sequences",
		"5. Tables, Columns, Comments & Grants",
		"6. Primary Key, Unique & Check Constraints",
		"7. Foreign Key Constraints",
		"8. Views & Materialized Views",
		"9. Functions & Procedures",
		"10. Triggers",
		"11. Row-Level Security (RLS) Policies",
	}

	var txBlocks []string
	for i, stmts := range txPhases {
		if len(stmts) > 0 {
			txBlocks = append(txBlocks, "-- "+phaseLabels[i]+"\n"+strings.Join(stmts, "\n"))
		}
	}

	if len(txBlocks) > 0 {
		sb.WriteString("BEGIN;\n\n")
		sb.WriteString(strings.Join(txBlocks, "\n\n"))
		sb.WriteString("\n\nCOMMIT;\n")
	}

	if len(concurrentIndexes) > 0 {
		sb.WriteString("\n-- ------------------------------------------------------------\n")
		sb.WriteString("-- Non-Blocking Concurrent Indexes (MUST run outside BEGIN/COMMIT)\n")
		sb.WriteString("-- ------------------------------------------------------------\n")
		sb.WriteString(strings.Join(concurrentIndexes, "\n"))
		sb.WriteString("\n")
	}

	if len(breakingItems) > 0 {
		sb.WriteString("\n-- ============================================================\n")
		sb.WriteString("-- BREAKING / REVIEW REQUIRED BEFORE RUNNING\n")
		sb.WriteString("-- ============================================================\n")
		sb.WriteString(strings.Join(breakingItems, "\n\n"))
		sb.WriteString("\n")
	}

	return sb.String()
}

func buildMultiCompareReport(
	baselineID string,
	targetOrder []PgCompareTargetInput,
	snaps map[string]*pgMultiSnapshot,
	errs map[string]error,
	durations map[string]int64,
	opts PgMultiCompareOptions,
) *PgMultiCompareReport {
	opts = normalizeMultiCompareOptions(opts)

	baselineLabel := baselineID
	for _, t := range targetOrder {
		if t.ID == baselineID {
			baselineLabel = t.Label
			break
		}
	}

	report := &PgMultiCompareReport{
		GeneratedAt:     time.Now().UTC().Format(time.RFC3339),
		BaselineID:      baselineID,
		BaselineLabel:   baselineLabel,
		ScopeMode:       opts.ScopeMode,
		SelectedSchemas: append([]string{}, opts.Schemas...),
		SelectedTables:  append([]string{}, opts.Tables...),
		Summaries:       make([]PgCompareDbSummary, 0, len(targetOrder)),
		Rows:            []PgCompareObjectRow{},
	}

	reachableIDs := make([]string, 0, len(targetOrder))
	for _, t := range targetOrder {
		if errs[t.ID] == nil && snaps[t.ID] != nil {
			reachableIDs = append(reachableIDs, t.ID)
		}
	}

	// Track per-target aggregated sync SQL items for dependency ordering
	syncItemsByTarget := make(map[string][]syncSqlItem, len(targetOrder))

	// ─── 1. Compare Tables ──────────────────────────────────────────────────
	if opts.IncludeTables {
		tblKeySet := make(map[string]bool)
		for _, id := range reachableIDs {
			for k := range snaps[id].Tables {
				tblKeySet[k] = true
			}
		}
		tblKeys := sortedMapKeys(tblKeySet)
		for _, k := range tblKeys {
			row := compareTableAcrossTargets(k, baselineID, targetOrder, snaps, errs, opts)
			report.Rows = append(report.Rows, row)
			for _, t := range targetOrder {
				if cell, ok := row.Cells[t.ID]; ok && strings.TrimSpace(cell.SyncSQL) != "" {
					syncItemsByTarget[t.ID] = append(syncItemsByTarget[t.ID], syncSqlItem{
						Category:   "table",
						SQL:        cell.SyncSQL,
						IsBreaking: cell.IsBreaking,
					})
				}
			}
		}
	}

	// ─── 2. Compare Generic Object Categories in deterministic order ────────
	compareGenericCategory := func(pick func(*pgMultiSnapshot) map[string]pgCompareGenericObj) {
		keySet := make(map[string]bool)
		for _, id := range reachableIDs {
			for k := range pick(snaps[id]) {
				keySet[k] = true
			}
		}
		keys := sortedMapKeys(keySet)
		for _, k := range keys {
			row := compareGenericObjAcrossTargets(k, baselineID, targetOrder, snaps, errs, opts, pick)
			report.Rows = append(report.Rows, row)
			for _, t := range targetOrder {
				if cell, ok := row.Cells[t.ID]; ok && strings.TrimSpace(cell.SyncSQL) != "" {
					syncItemsByTarget[t.ID] = append(syncItemsByTarget[t.ID], syncSqlItem{
						Category:   row.Category,
						SQL:        cell.SyncSQL,
						IsBreaking: cell.IsBreaking,
					})
				}
			}
		}
	}

	if opts.ScopeMode != "tables" {
		compareGenericCategory(func(s *pgMultiSnapshot) map[string]pgCompareGenericObj { return s.Schemas })
	}
	if opts.IncludeConstraints {
		compareGenericCategory(func(s *pgMultiSnapshot) map[string]pgCompareGenericObj { return s.Constraint })
	}
	if opts.IncludeIndexes {
		compareGenericCategory(func(s *pgMultiSnapshot) map[string]pgCompareGenericObj { return s.Indexes })
	}
	if opts.IncludeViews && opts.ScopeMode != "tables" {
		compareGenericCategory(func(s *pgMultiSnapshot) map[string]pgCompareGenericObj { return s.Views })
		compareGenericCategory(func(s *pgMultiSnapshot) map[string]pgCompareGenericObj { return s.MatViews })
	}
	if opts.IncludeFunctions && opts.ScopeMode != "tables" {
		compareGenericCategory(func(s *pgMultiSnapshot) map[string]pgCompareGenericObj { return s.Functions })
	}
	if opts.IncludeTriggers {
		compareGenericCategory(func(s *pgMultiSnapshot) map[string]pgCompareGenericObj { return s.Triggers })
	}
	if opts.IncludeSequences && opts.ScopeMode != "tables" {
		compareGenericCategory(func(s *pgMultiSnapshot) map[string]pgCompareGenericObj { return s.Sequences })
	}
	if opts.IncludeTypes && opts.ScopeMode != "tables" {
		compareGenericCategory(func(s *pgMultiSnapshot) map[string]pgCompareGenericObj { return s.Types })
	}
	if opts.IncludeExtensions && opts.ScopeMode == "full" {
		compareGenericCategory(func(s *pgMultiSnapshot) map[string]pgCompareGenericObj { return s.Extensions })
	}
	if opts.IncludeRLS {
		compareGenericCategory(func(s *pgMultiSnapshot) map[string]pgCompareGenericObj { return s.RLS })
	}

	// ─── 3. Compute Overall & Per-DB Summaries ──────────────────────────────
	report.TotalObjects = len(report.Rows)
	for _, r := range report.Rows {
		switch r.OverallStatus {
		case "match":
			report.MatchedObjects++
		case "missing":
			report.MissingObjects++
		case "extra":
			report.ExtraObjects++
		default:
			report.MismatchedObjects++
		}
	}
	if report.TotalObjects > 0 {
		report.OverallParityPercent = float64(report.MatchedObjects) * 100.0 / float64(report.TotalObjects)
	} else {
		report.OverallParityPercent = 100.0
	}

	for _, t := range targetOrder {
		errObj := errs[t.ID]
		connected := errObj == nil && snaps[t.ID] != nil
		summary := PgCompareDbSummary{
			TargetID:    t.ID,
			Label:       t.Label,
			Environment: t.Environment,
			Database:    t.Database,
			IsBaseline:  t.ID == baselineID,
			Connected:   connected,
			DurationMs:  durations[t.ID],
		}
		if errObj != nil {
			summary.Error = errObj.Error()
		}
		if connected {
			for _, r := range report.Rows {
				cell := r.Cells[t.ID]
				if cell.Status == "absent" || cell.Status == "" {
					continue
				}
				summary.TotalObjects++
				switch cell.Status {
				case "match":
					summary.Matched++
				case "missing":
					summary.Missing++
				case "extra":
					summary.Extra++
				case "mismatch":
					summary.Mismatched++
				}
			}
			if summary.TotalObjects > 0 {
				summary.ParityPercent = float64(summary.Matched) * 100.0 / float64(summary.TotalObjects)
			} else {
				summary.ParityPercent = 100.0
			}
			if t.ID != baselineID {
				summary.SyncSQL = buildDependencyOrderedSyncSQL(
					baselineLabel, report.ScopeMode, t.Label, t.Database, syncItemsByTarget[t.ID],
				)
			}
		}
		report.Summaries = append(report.Summaries, summary)
	}

	return report
}

func compareTableAcrossTargets(
	key string,
	baselineID string,
	targetOrder []PgCompareTargetInput,
	snaps map[string]*pgMultiSnapshot,
	errs map[string]error,
	opts PgMultiCompareOptions,
) PgCompareObjectRow {
	schema, table := splitSchemaTable(key)
	cells := make(map[string]PgCompareObjectCell, len(targetOrder))

	baseSnap := snaps[baselineID]
	var baseMeta pgCompareTableMeta
	hasBase := false
	if baseSnap != nil {
		baseMeta, hasBase = baseSnap.Tables[key]
	}

	// Collect all column names across reachable DBs preserving baseline order first
	colOrder := make([]string, 0, 16)
	seenCol := make(map[string]bool)
	if hasBase {
		for _, c := range baseMeta.Columns {
			if !seenCol[c.Name] {
				seenCol[c.Name] = true
				colOrder = append(colOrder, c.Name)
			}
		}
	}
	extraCols := make([]string, 0)
	for _, t := range targetOrder {
		snap := snaps[t.ID]
		if snap == nil {
			continue
		}
		meta, ok := snap.Tables[key]
		if !ok {
			continue
		}
		for _, c := range meta.Columns {
			if !seenCol[c.Name] {
				seenCol[c.Name] = true
				extraCols = append(extraCols, c.Name)
			}
		}
	}
	sort.Strings(extraCols)
	colOrder = append(colOrder, extraCols...)

	// Build ColumnDiffs across all reachable targets
	colDiffs := make([]PgCompareColumnDiff, 0, len(colOrder))
	for _, colName := range colOrder {
		defs := make(map[string]string, len(targetOrder))
		var baseCol *pgCompareColumnMeta
		if hasBase {
			for i := range baseMeta.Columns {
				if baseMeta.Columns[i].Name == colName {
					baseCol = &baseMeta.Columns[i]
					break
				}
			}
		}
		colMissingCount := 0
		colExtraCount := 0
		colMismatchCount := 0
		reasonsSet := make(map[string]bool)

		for _, t := range targetOrder {
			if errs[t.ID] != nil || snaps[t.ID] == nil {
				continue
			}
			tMeta, tHasTbl := snaps[t.ID].Tables[key]
			if !tHasTbl {
				continue
			}
			var tCol *pgCompareColumnMeta
			for i := range tMeta.Columns {
				if tMeta.Columns[i].Name == colName {
					tCol = &tMeta.Columns[i]
					break
				}
			}
			if tCol != nil {
				defTxt := formatMultiColumnDef(*tCol)
				if !opts.IgnoreComments && tCol.Comment != "" {
					defTxt += " /* " + tCol.Comment + " */"
				}
				defs[t.ID] = defTxt
			} else {
				defs[t.ID] = ""
			}

			if t.ID == baselineID {
				continue
			}
			if baseCol == nil && tCol != nil {
				colExtraCount++
				reasonsSet["extra column"] = true
			} else if baseCol != nil && tCol == nil {
				colMissingCount++
				reasonsSet["missing column"] = true
			} else if baseCol != nil && tCol != nil {
				if baseCol.DataType != tCol.DataType {
					colMismatchCount++
					reasonsSet["data type"] = true
				}
				if baseCol.IsNullable != tCol.IsNullable {
					colMismatchCount++
					reasonsSet["nullability"] = true
				}
				if normalizeCompareText(baseCol.DefaultVal, opts.IgnoreWhitespace) != normalizeCompareText(tCol.DefaultVal, opts.IgnoreWhitespace) {
					colMismatchCount++
					reasonsSet["default"] = true
				}
				if baseCol.Identity != tCol.Identity || baseCol.Generated != tCol.Generated {
					colMismatchCount++
					reasonsSet["identity/generated"] = true
				}
				if !opts.IgnoreColumnOrder && baseCol.Ordinal != tCol.Ordinal {
					colMismatchCount++
					reasonsSet["ordinal position"] = true
				}
				if !opts.IgnoreComments && normalizeCompareText(baseCol.Comment, opts.IgnoreWhitespace) != normalizeCompareText(tCol.Comment, opts.IgnoreWhitespace) {
					colMismatchCount++
					reasonsSet["comment"] = true
				}
			}
		}

		cStatus := "match"
		if colMismatchCount > 0 {
			cStatus = "mismatch"
		} else if colMissingCount > 0 && colExtraCount == 0 {
			cStatus = "missing"
		} else if colExtraCount > 0 && colMissingCount == 0 {
			cStatus = "extra"
		} else if colMissingCount > 0 || colExtraCount > 0 {
			cStatus = "mismatch"
		}

		colDiffs = append(colDiffs, PgCompareColumnDiff{
			ColumnName:  colName,
			Status:      cStatus,
			Definitions: defs,
			DiffReasons: sortedMapKeys(reasonsSet),
		})
	}

	// Build AttributeDiffs (Kind, Column Count, Row Count, Data Checksum)
	attrDiffs := make([]PgCompareAttributeDiff, 0, 4)
	addAttr := func(field string, extractor func(pgCompareTableMeta) string) {
		vals := make(map[string]string, len(targetOrder))
		unique := make(map[string]bool)
		for _, t := range targetOrder {
			if errs[t.ID] != nil || snaps[t.ID] == nil {
				continue
			}
			if m, ok := snaps[t.ID].Tables[key]; ok {
				v := extractor(m)
				vals[t.ID] = v
				unique[v] = true
			} else {
				vals[t.ID] = "—"
				unique["—"] = true
			}
		}
		attrDiffs = append(attrDiffs, PgCompareAttributeDiff{
			Field:    field,
			Values:   vals,
			AllMatch: len(unique) <= 1,
		})
	}
	addAttr("Table Kind", func(m pgCompareTableMeta) string { return m.Kind })
	addAttr("Columns", func(m pgCompareTableMeta) string { return fmt.Sprintf("%d", len(m.Columns)) })
	if !opts.IgnoreComments {
		addAttr("Table Comment", func(m pgCompareTableMeta) string {
			if m.Comment == "" {
				return "—"
			}
			return m.Comment
		})
	}
	if opts.IncludePrivileges {
		addAttr("Privileges", func(m pgCompareTableMeta) string {
			if len(m.Grants) == 0 {
				return "None"
			}
			return strings.Join(m.Grants, "\n")
		})
	}
	if opts.RowCountMode != "none" {
		addAttr("Row Count", func(m pgCompareTableMeta) string {
			if m.RowCount == nil {
				return "N/A"
			}
			return fmt.Sprintf("%d", *m.RowCount)
		})
	}
	if opts.IncludeDataChecksum {
		addAttr("Data Hash", func(m pgCompareTableMeta) string {
			if m.DataHash != "" {
				return m.DataHash
			}
			if m.HashNote != "" {
				return m.HashNote
			}
			return "N/A"
		})
	}

	// Evaluate per-DB cell status + generate safe sync SQL
	anyMissing := false
	anyExtra := false
	anyMismatch := false
	anyBreaking := false
	rowRisk := ""
	detailedReasons := make([]string, 0, 8)
	seenDetail := make(map[string]bool)
	addDetail := func(msg string) {
		if msg != "" && !seenDetail[msg] {
			seenDetail[msg] = true
			detailedReasons = append(detailedReasons, msg)
		}
	}

	for _, t := range targetOrder {
		if err := errs[t.ID]; err != nil {
			cells[t.ID] = PgCompareObjectCell{
				Status:  "error",
				Summary: "Unreachable: " + err.Error(),
			}
			continue
		}
		snap := snaps[t.ID]
		if snap == nil {
			cells[t.ID] = PgCompareObjectCell{Status: "error", Summary: "No snapshot"}
			continue
		}
		tMeta, inTgt := snap.Tables[key]

		if t.ID == baselineID {
			if hasBase {
				summary := fmt.Sprintf("%d cols (Baseline)", len(baseMeta.Columns))
				if baseMeta.RowCount != nil {
					summary = fmt.Sprintf("%d cols · %d rows", len(baseMeta.Columns), *baseMeta.RowCount)
				}
				cells[t.ID] = PgCompareObjectCell{
					Status:     "match",
					Summary:    summary,
					Definition: baseMeta.Definition,
					RowCount:   baseMeta.RowCount,
					DataHash:   baseMeta.DataHash,
				}
			} else {
				cells[t.ID] = PgCompareObjectCell{
					Status:  "absent",
					Summary: "Not in Baseline",
				}
			}
			continue
		}

		if !hasBase && !inTgt {
			cells[t.ID] = PgCompareObjectCell{
				Status:  "absent",
				Summary: "— Not in DB",
			}
			continue
		}

		if hasBase && !inTgt {
			anyMissing = true
			rowRisk = higherRiskLevel(rowRisk, "safe")
			addDetail(fmt.Sprintf("table missing in %s (%d cols in baseline)", t.Label, len(baseMeta.Columns)))
			createSQL := baseMeta.Definition
			if !opts.IgnoreComments {
				var cmtLines []string
				if baseMeta.Comment != "" {
					cmtLines = append(cmtLines, fmt.Sprintf("COMMENT ON TABLE %s IS %s;", qualifyTablePG(schema, table), quoteLitPG(baseMeta.Comment)))
				}
				for _, bc := range baseMeta.Columns {
					if bc.Comment != "" {
						cmtLines = append(cmtLines, fmt.Sprintf("COMMENT ON COLUMN %s.%s IS %s;", qualifyTablePG(schema, table), quoteIdentPG(bc.Name), quoteLitPG(bc.Comment)))
					}
				}
				if len(cmtLines) > 0 {
					createSQL += "\n" + strings.Join(cmtLines, "\n")
				}
			}
			cells[t.ID] = PgCompareObjectCell{
				Status:    "missing",
				Summary:   "✗ Missing in Target",
				SyncSQL:   createSQL,
				RiskLevel: "safe",
			}
			continue
		}

		if !hasBase && inTgt {
			anyExtra = true
			anyBreaking = true
			rowRisk = higherRiskLevel(rowRisk, "breaking")
			addDetail(fmt.Sprintf("extra table in %s (%d cols)", t.Label, len(tMeta.Columns)))
			dropSQL := fmt.Sprintf("-- [REVIEW BEFORE RUNNING] Extra table not in baseline (%s)\nDROP TABLE IF EXISTS %s;", key, qualifyTablePG(schema, table))
			cells[t.ID] = PgCompareObjectCell{
				Status:     "extra",
				Summary:    fmt.Sprintf("+ Extra (%d cols)", len(tMeta.Columns)),
				Definition: tMeta.Definition,
				RowCount:   tMeta.RowCount,
				DataHash:   tMeta.DataHash,
				SyncSQL:    dropSQL,
				IsBreaking: true,
				RiskLevel:  "breaking",
			}
			continue
		}

		// Both Baseline and Target have the table: compare columns + comments + grants + optional rows/hash
		diffNotes := make([]string, 0, 4)
		syncStmts := make([]string, 0, 4)
		cellBreaking := false
		cellRisk := ""
		qTbl := qualifyTablePG(schema, table)

		baseColMap := make(map[string]pgCompareColumnMeta, len(baseMeta.Columns))
		for _, c := range baseMeta.Columns {
			baseColMap[c.Name] = c
		}
		tgtColMap := make(map[string]pgCompareColumnMeta, len(tMeta.Columns))
		for _, c := range tMeta.Columns {
			tgtColMap[c.Name] = c
		}

		colDiffCount := 0
		for _, bc := range baseMeta.Columns {
			tc, ok := tgtColMap[bc.Name]
			if !ok {
				colDiffCount++
				cellRisk = higherRiskLevel(cellRisk, "safe")
				addDetail(fmt.Sprintf("missing col: %s (%s)", bc.Name, bc.DataType))
				syncStmts = append(syncStmts, fmt.Sprintf("ALTER TABLE %s ADD COLUMN IF NOT EXISTS %s;", qTbl, formatMultiColumnCreateLine(bc)))
				if !opts.IgnoreComments && bc.Comment != "" {
					syncStmts = append(syncStmts, fmt.Sprintf("COMMENT ON COLUMN %s.%s IS %s;", qTbl, quoteIdentPG(bc.Name), quoteLitPG(bc.Comment)))
				}
				continue
			}
			colChanged := false
			if bc.DataType != tc.DataType {
				colChanged = true
				addDetail(fmt.Sprintf("%s: %s ≠ %s", bc.Name, tc.DataType, bc.DataType))
				cellBreaking = true
				cellRisk = higherRiskLevel(cellRisk, "breaking")
				syncStmts = append(syncStmts, fmt.Sprintf("-- [REVIEW] Type differs on %s.%s: baseline=%s target=%s\nALTER TABLE %s ALTER COLUMN %s TYPE %s;",
					qTbl, quoteIdentPG(bc.Name), bc.DataType, tc.DataType, qTbl, quoteIdentPG(bc.Name), bc.DataType))
			}
			if bc.IsNullable != tc.IsNullable {
				colChanged = true
				if !bc.IsNullable {
					addDetail(fmt.Sprintf("%s: nullable ≠ NOT NULL", bc.Name))
					cellBreaking = true
					cellRisk = higherRiskLevel(cellRisk, "breaking")
					syncStmts = append(syncStmts, fmt.Sprintf("-- [REVIEW] Ensure no NULLs before enforcing NOT NULL\nALTER TABLE %s ALTER COLUMN %s SET NOT NULL;", qTbl, quoteIdentPG(bc.Name)))
				} else {
					addDetail(fmt.Sprintf("%s: NOT NULL ≠ nullable", bc.Name))
					cellRisk = higherRiskLevel(cellRisk, "caution")
					syncStmts = append(syncStmts, fmt.Sprintf("ALTER TABLE %s ALTER COLUMN %s DROP NOT NULL;", qTbl, quoteIdentPG(bc.Name)))
				}
			}
			if normalizeCompareText(bc.DefaultVal, opts.IgnoreWhitespace) != normalizeCompareText(tc.DefaultVal, opts.IgnoreWhitespace) {
				colChanged = true
				addDetail(fmt.Sprintf("%s: default differs", bc.Name))
				cellRisk = higherRiskLevel(cellRisk, "caution")
				if bc.DefaultVal == "" {
					syncStmts = append(syncStmts, fmt.Sprintf("ALTER TABLE %s ALTER COLUMN %s DROP DEFAULT;", qTbl, quoteIdentPG(bc.Name)))
				} else if bc.Identity == "" && bc.Generated == "" {
					syncStmts = append(syncStmts, fmt.Sprintf("ALTER TABLE %s ALTER COLUMN %s SET DEFAULT %s;", qTbl, quoteIdentPG(bc.Name), bc.DefaultVal))
				}
			}
			if !opts.IgnoreColumnOrder && bc.Ordinal != tc.Ordinal {
				colChanged = true
				addDetail(fmt.Sprintf("%s: ordinal position", bc.Name))
				cellRisk = higherRiskLevel(cellRisk, "caution")
			}
			if !opts.IgnoreComments && normalizeCompareText(bc.Comment, opts.IgnoreWhitespace) != normalizeCompareText(tc.Comment, opts.IgnoreWhitespace) {
				colChanged = true
				addDetail(fmt.Sprintf("%s: comment differs", bc.Name))
				cellRisk = higherRiskLevel(cellRisk, "safe")
				if bc.Comment == "" {
					syncStmts = append(syncStmts, fmt.Sprintf("COMMENT ON COLUMN %s.%s IS NULL;", qTbl, quoteIdentPG(bc.Name)))
				} else {
					syncStmts = append(syncStmts, fmt.Sprintf("COMMENT ON COLUMN %s.%s IS %s;", qTbl, quoteIdentPG(bc.Name), quoteLitPG(bc.Comment)))
				}
			}
			if colChanged {
				colDiffCount++
			}
		}
		for _, tc := range tMeta.Columns {
			if _, ok := baseColMap[tc.Name]; !ok {
				colDiffCount++
				cellBreaking = true
				cellRisk = higherRiskLevel(cellRisk, "breaking")
				addDetail(fmt.Sprintf("extra col: %s (%s)", tc.Name, tc.DataType))
				syncStmts = append(syncStmts, fmt.Sprintf("-- [REVIEW BEFORE RUNNING] Extra column in target\nALTER TABLE %s DROP COLUMN IF EXISTS %s;", qTbl, quoteIdentPG(tc.Name)))
			}
		}
		if colDiffCount > 0 {
			diffNotes = append(diffNotes, fmt.Sprintf("%d col diff", colDiffCount))
		}

		if !opts.IgnoreComments && normalizeCompareText(baseMeta.Comment, opts.IgnoreWhitespace) != normalizeCompareText(tMeta.Comment, opts.IgnoreWhitespace) {
			diffNotes = append(diffNotes, "comment")
			addDetail("table comment differs")
			cellRisk = higherRiskLevel(cellRisk, "safe")
			if baseMeta.Comment == "" {
				syncStmts = append(syncStmts, fmt.Sprintf("COMMENT ON TABLE %s IS NULL;", qTbl))
			} else {
				syncStmts = append(syncStmts, fmt.Sprintf("COMMENT ON TABLE %s IS %s;", qTbl, quoteLitPG(baseMeta.Comment)))
			}
		}

		if opts.IncludePrivileges && strings.Join(baseMeta.Grants, "|") != strings.Join(tMeta.Grants, "|") {
			diffNotes = append(diffNotes, "grants")
			addDetail("table privileges differ")
			cellRisk = higherRiskLevel(cellRisk, "caution")
			baseGrantMap := make(map[string]string, len(baseMeta.Grants))
			for _, g := range baseMeta.Grants {
				if parts := strings.SplitN(g, ":", 2); len(parts) == 2 {
					baseGrantMap[parts[0]] = parts[1]
				}
			}
			tgtGrantMap := make(map[string]string, len(tMeta.Grants))
			for _, g := range tMeta.Grants {
				if parts := strings.SplitN(g, ":", 2); len(parts) == 2 {
					tgtGrantMap[parts[0]] = parts[1]
				}
			}
			for grantee, privs := range baseGrantMap {
				if tgtGrantMap[grantee] != privs {
					granteeIdent := "PUBLIC"
					if !strings.EqualFold(grantee, "PUBLIC") {
						granteeIdent = quoteIdentPG(grantee)
					}
					syncStmts = append(syncStmts, fmt.Sprintf("GRANT %s ON TABLE %s TO %s;", strings.ReplaceAll(privs, ",", ", "), qTbl, granteeIdent))
				}
			}
		}

		if opts.RowCountMode == "exact" && baseMeta.RowCount != nil && tMeta.RowCount != nil && *baseMeta.RowCount != *tMeta.RowCount {
			delta := *tMeta.RowCount - *baseMeta.RowCount
			sign := "+"
			if delta < 0 {
				sign = ""
			}
			diffNotes = append(diffNotes, fmt.Sprintf("rows %s%d", sign, delta))
			addDetail(fmt.Sprintf("row count %s%d", sign, delta))
			cellRisk = higherRiskLevel(cellRisk, "caution")
		}

		if opts.IncludeDataChecksum && baseMeta.DataHash != "" && tMeta.DataHash != "" && baseMeta.DataHash != tMeta.DataHash {
			diffNotes = append(diffNotes, "data hash ≠")
			addDetail("data checksum mismatch")
			cellRisk = higherRiskLevel(cellRisk, "caution")
		}

		if len(diffNotes) == 0 {
			summary := fmt.Sprintf("✓ Identical (%d cols)", len(tMeta.Columns))
			if tMeta.RowCount != nil {
				summary = fmt.Sprintf("✓ Identical (%d rows)", *tMeta.RowCount)
			}
			cells[t.ID] = PgCompareObjectCell{
				Status:     "match",
				Summary:    summary,
				Definition: tMeta.Definition,
				RowCount:   tMeta.RowCount,
				DataHash:   tMeta.DataHash,
			}
		} else {
			anyMismatch = true
			if cellBreaking {
				anyBreaking = true
			}
			if cellRisk == "" {
				cellRisk = "caution"
			}
			rowRisk = higherRiskLevel(rowRisk, cellRisk)
			cells[t.ID] = PgCompareObjectCell{
				Status:     "mismatch",
				Summary:    "≠ Drifted (" + strings.Join(diffNotes, ", ") + ")",
				Definition: tMeta.Definition,
				RowCount:   tMeta.RowCount,
				DataHash:   tMeta.DataHash,
				SyncSQL:    strings.Join(syncStmts, "\n"),
				IsBreaking: cellBreaking,
				RiskLevel:  cellRisk,
			}
		}
	}

	overall := "match"
	if anyMismatch || (anyMissing && anyExtra) {
		overall = "mismatch"
	} else if anyMissing {
		overall = "missing"
	} else if anyExtra {
		overall = "extra"
	}

	diffSummaryText := "All reachable databases are identical"
	if overall != "match" {
		diffSummaryText = formatConcreteDiffList(detailedReasons, "Differences detected")
	}

	return PgCompareObjectRow{
		Key:            "table:" + key,
		Category:       "table",
		Schema:         schema,
		Name:           table,
		OverallStatus:  overall,
		DiffSummary:    diffSummaryText,
		Cells:          cells,
		ColumnDiffs:    colDiffs,
		AttributeDiffs: attrDiffs,
		IsBreaking:     anyBreaking,
		RiskLevel:      rowRisk,
	}
}

func compareGenericObjAcrossTargets(
	key string,
	baselineID string,
	targetOrder []PgCompareTargetInput,
	snaps map[string]*pgMultiSnapshot,
	errs map[string]error,
	opts PgMultiCompareOptions,
	pick func(*pgMultiSnapshot) map[string]pgCompareGenericObj,
) PgCompareObjectRow {
	cells := make(map[string]PgCompareObjectCell, len(targetOrder))

	var metaObj pgCompareGenericObj
	hasMeta := false
	var baseObj pgCompareGenericObj
	hasBase := false

	if snaps[baselineID] != nil {
		if b, ok := pick(snaps[baselineID])[key]; ok {
			baseObj = b
			hasBase = true
			metaObj = b
			hasMeta = true
		}
	}
	if !hasMeta {
		for _, t := range targetOrder {
			if snaps[t.ID] == nil {
				continue
			}
			if o, ok := pick(snaps[t.ID])[key]; ok {
				metaObj = o
				hasMeta = true
				break
			}
		}
	}

	// Build AttributeDiffs
	attrKeysSet := make(map[string]bool)
	for _, t := range targetOrder {
		if snaps[t.ID] == nil {
			continue
		}
		if o, ok := pick(snaps[t.ID])[key]; ok {
			for ak := range o.Attrs {
				attrKeysSet[ak] = true
			}
		}
	}
	attrKeys := sortedMapKeys(attrKeysSet)
	attrDiffs := make([]PgCompareAttributeDiff, 0, len(attrKeys))
	for _, ak := range attrKeys {
		vals := make(map[string]string, len(targetOrder))
		unique := make(map[string]bool)
		for _, t := range targetOrder {
			if errs[t.ID] != nil || snaps[t.ID] == nil {
				continue
			}
			if o, ok := pick(snaps[t.ID])[key]; ok {
				v := o.Attrs[ak]
				vals[t.ID] = v
				unique[normalizeCompareText(v, opts.IgnoreWhitespace)] = true
			} else {
				vals[t.ID] = "—"
				unique["—"] = true
			}
		}
		attrDiffs = append(attrDiffs, PgCompareAttributeDiff{
			Field:    ak,
			Values:   vals,
			AllMatch: len(unique) <= 1,
		})
	}

	anyMissing := false
	anyExtra := false
	anyMismatch := false
	anyBreaking := false
	rowRisk := ""

	baseNormDef := ""
	if hasBase {
		baseNormDef = normalizeGenericObjSignature(baseObj, opts)
	}

	for _, t := range targetOrder {
		if err := errs[t.ID]; err != nil {
			cells[t.ID] = PgCompareObjectCell{
				Status:  "error",
				Summary: "Unreachable: " + err.Error(),
			}
			continue
		}
		snap := snaps[t.ID]
		if snap == nil {
			cells[t.ID] = PgCompareObjectCell{Status: "error", Summary: "No snapshot"}
			continue
		}
		obj, inTgt := pick(snap)[key]

		if t.ID == baselineID {
			if hasBase {
				cells[t.ID] = PgCompareObjectCell{
					Status:     "match",
					Summary:    "Present (Baseline)",
					Definition: baseObj.Definition,
				}
			} else {
				cells[t.ID] = PgCompareObjectCell{
					Status:  "absent",
					Summary: "Not in Baseline",
				}
			}
			continue
		}

		if !hasBase && !inTgt {
			cells[t.ID] = PgCompareObjectCell{
				Status:  "absent",
				Summary: "— Not in DB",
			}
			continue
		}

		if hasBase && !inTgt {
			anyMissing = true
			syncSQL := ensureSemicolon(baseObj.Definition)
			cellRisk := "safe"
			if baseObj.Category == "index" {
				syncSQL = makeIndexConcurrentSQL(baseObj.Definition)
			} else if baseObj.Category == "constraint" {
				cellRisk = "caution"
			}
			rowRisk = higherRiskLevel(rowRisk, cellRisk)
			cells[t.ID] = PgCompareObjectCell{
				Status:    "missing",
				Summary:   "✗ Missing in Target",
				SyncSQL:   syncSQL,
				RiskLevel: cellRisk,
			}
			continue
		}

		if !hasBase && inTgt {
			anyExtra = true
			anyBreaking = true
			rowRisk = higherRiskLevel(rowRisk, "breaking")
			cells[t.ID] = PgCompareObjectCell{
				Status:     "extra",
				Summary:    "+ Extra in Target",
				Definition: obj.Definition,
				SyncSQL:    buildDropSQLForGenericObj(obj),
				IsBreaking: true,
				RiskLevel:  "breaking",
			}
			continue
		}

		// Both exist
		tNormDef := normalizeGenericObjSignature(obj, opts)
		if tNormDef == baseNormDef {
			cells[t.ID] = PgCompareObjectCell{
				Status:     "match",
				Summary:    "✓ Identical",
				Definition: obj.Definition,
			}
		} else {
			anyMismatch = true
			syncSQL, breaking := buildModifySQLForGenericObj(baseObj, obj)
			cellRisk := "caution"
			if breaking {
				anyBreaking = true
				cellRisk = "breaking"
			} else if baseObj.Category == "view" || baseObj.Category == "function" {
				cellRisk = "safe"
			}
			rowRisk = higherRiskLevel(rowRisk, cellRisk)
			cells[t.ID] = PgCompareObjectCell{
				Status:     "mismatch",
				Summary:    "≠ Drifted",
				Definition: obj.Definition,
				SyncSQL:    syncSQL,
				IsBreaking: breaking,
				RiskLevel:  cellRisk,
			}
		}
	}

	overall := "match"
	if anyMismatch || (anyMissing && anyExtra) {
		overall = "mismatch"
	} else if anyMissing {
		overall = "missing"
	} else if anyExtra {
		overall = "extra"
	}

	diffText := "All reachable databases are identical"
	switch overall {
	case "missing":
		diffText = fmt.Sprintf("Missing in target DB(s) — present in baseline (%s)", metaObj.Category)
	case "extra":
		diffText = fmt.Sprintf("Extra %s only in target DB(s) — absent in baseline", metaObj.Category)
	case "mismatch":
		cat := metaObj.Category
		if len(cat) > 0 {
			cat = strings.ToUpper(cat[:1]) + cat[1:]
		}
		var diffFields []string
		for _, ad := range attrDiffs {
			if !ad.AllMatch {
				diffFields = append(diffFields, ad.Field)
			}
		}
		if len(diffFields) > 0 {
			diffText = fmt.Sprintf("%s differs (%s)", cat, strings.Join(diffFields, ", "))
		} else {
			diffText = fmt.Sprintf("%s SQL definition differs from baseline", cat)
		}
	}

	return PgCompareObjectRow{
		Key:            metaObj.Key,
		Category:       metaObj.Category,
		Schema:         metaObj.Schema,
		Name:           metaObj.Name,
		ParentTable:    metaObj.ParentTable,
		OverallStatus:  overall,
		DiffSummary:    diffText,
		Cells:          cells,
		AttributeDiffs: attrDiffs,
		IsBreaking:     anyBreaking,
		RiskLevel:      rowRisk,
	}
}

func normalizeGenericObjSignature(o pgCompareGenericObj, opts PgMultiCompareOptions) string {
	def := normalizeCompareText(o.Definition, opts.IgnoreWhitespace)
	if o.Category == "sequence" && !opts.IgnoreSequenceValue {
		if lv, ok := o.Attrs["LastValue"]; ok {
			def += "|LAST_VALUE=" + lv
		}
	}
	if o.Category == "extension" {
		if v, ok := o.Attrs["Version"]; ok {
			def += "|VERSION=" + v
		}
	}
	if o.Category == "matview" {
		if p, ok := o.Attrs["Populated"]; ok {
			def += "|POPULATED=" + p
		}
	}
	return def
}

func ensureSemicolon(s string) string {
	tr := strings.TrimSpace(s)
	if tr == "" {
		return ""
	}
	if !strings.HasSuffix(tr, ";") {
		return tr + ";"
	}
	return tr
}

func buildDropSQLForGenericObj(o pgCompareGenericObj) string {
	qName := qualifyTablePG(o.Schema, o.Name)
	switch o.Category {
	case "schema":
		return fmt.Sprintf("-- [REVIEW BEFORE RUNNING] Extra schema\nDROP SCHEMA IF EXISTS %s;", quoteIdentPG(o.Name))
	case "index":
		return fmt.Sprintf("-- [REVIEW BEFORE RUNNING] Extra index\nDROP INDEX CONCURRENTLY IF EXISTS %s;", qName)
	case "constraint":
		s, t := splitSchemaTable(o.ParentTable)
		return fmt.Sprintf("-- [REVIEW BEFORE RUNNING] Extra constraint\nALTER TABLE %s DROP CONSTRAINT IF EXISTS %s;", qualifyTablePG(s, t), quoteIdentPG(o.Name))
	case "view":
		return fmt.Sprintf("-- [REVIEW BEFORE RUNNING] Extra view\nDROP VIEW IF EXISTS %s;", qName)
	case "matview":
		return fmt.Sprintf("-- [REVIEW BEFORE RUNNING] Extra materialized view\nDROP MATERIALIZED VIEW IF EXISTS %s;", qName)
	case "function":
		return fmt.Sprintf("-- [REVIEW BEFORE RUNNING] Extra routine\nDROP FUNCTION IF EXISTS %s.%s;", quoteIdentPG(o.Schema), o.Name)
	case "trigger":
		s, t := splitSchemaTable(o.ParentTable)
		return fmt.Sprintf("-- [REVIEW BEFORE RUNNING] Extra trigger\nDROP TRIGGER IF EXISTS %s ON %s;", quoteIdentPG(o.Name), qualifyTablePG(s, t))
	case "sequence":
		return fmt.Sprintf("-- [REVIEW BEFORE RUNNING] Extra sequence\nDROP SEQUENCE IF EXISTS %s;", qName)
	case "type":
		return fmt.Sprintf("-- [REVIEW BEFORE RUNNING] Extra custom type\nDROP TYPE IF EXISTS %s;", qName)
	case "extension":
		return fmt.Sprintf("-- [REVIEW BEFORE RUNNING] Extra extension\nDROP EXTENSION IF EXISTS %s;", quoteIdentPG(o.Name))
	case "rls":
		s, t := splitSchemaTable(o.ParentTable)
		return fmt.Sprintf("-- [REVIEW BEFORE RUNNING] Extra RLS policy\nDROP POLICY IF EXISTS %s ON %s;", quoteIdentPG(o.Name), qualifyTablePG(s, t))
	default:
		return fmt.Sprintf("-- [REVIEW BEFORE RUNNING] Extra %s: %s", o.Category, o.Name)
	}
}

func buildModifySQLForGenericObj(baseObj, tgtObj pgCompareGenericObj) (string, bool) {
	switch baseObj.Category {
	case "view", "function":
		return ensureSemicolon(baseObj.Definition), false
	case "index":
		return fmt.Sprintf("-- [REVIEW] Index definition differs\n-- Target: %s\nDROP INDEX CONCURRENTLY IF EXISTS %s;\n%s",
			tgtObj.Definition, qualifyTablePG(baseObj.Schema, baseObj.Name), ensureSemicolon(baseObj.Definition)), true
	case "constraint":
		s, t := splitSchemaTable(baseObj.ParentTable)
		return fmt.Sprintf("-- [REVIEW] Constraint differs\nALTER TABLE %s DROP CONSTRAINT IF EXISTS %s;\n%s",
			qualifyTablePG(s, t), quoteIdentPG(baseObj.Name), ensureSemicolon(baseObj.Definition)), true
	case "rls":
		s, t := splitSchemaTable(baseObj.ParentTable)
		return fmt.Sprintf("DROP POLICY IF EXISTS %s ON %s;\n%s",
			quoteIdentPG(baseObj.Name), qualifyTablePG(s, t), ensureSemicolon(baseObj.Definition)), false
	case "trigger":
		s, t := splitSchemaTable(baseObj.ParentTable)
		return fmt.Sprintf("DROP TRIGGER IF EXISTS %s ON %s;\n%s",
			quoteIdentPG(baseObj.Name), qualifyTablePG(s, t), ensureSemicolon(baseObj.Definition)), false
	default:
		return fmt.Sprintf("-- [REVIEW] %s %s.%s differs from baseline\n-- Baseline:\n%s",
			strings.ToUpper(baseObj.Category), baseObj.Schema, baseObj.Name, ensureSemicolon(baseObj.Definition)), true
	}
}

func sortedMapKeys(m map[string]bool) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
