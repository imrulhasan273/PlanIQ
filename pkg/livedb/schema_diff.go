package livedb

import (
	"context"
	"database/sql"
	"fmt"
	"sort"
	"strings"
)

// SchemaDiffSummary counts differences across tables, indexes, and constraints.
type SchemaDiffSummary struct {
	TablesAdded        int `json:"tablesAdded"`
	TablesRemoved      int `json:"tablesRemoved"`
	TablesModified     int `json:"tablesModified"`
	IndexesAdded       int `json:"indexesAdded"`
	IndexesRemoved     int `json:"indexesRemoved"`
	IndexesChanged     int `json:"indexesChanged"`
	ConstraintsAdded   int `json:"constraintsAdded"`
	ConstraintsRemoved int `json:"constraintsRemoved"`
	ConstraintsChanged int `json:"constraintsChanged"`
}

// SchemaDiffItem represents a single schema difference and its generated safe DDL.
type SchemaDiffItem struct {
	Category   string `json:"category"` // "table" | "column" | "index" | "constraint"
	Action     string `json:"action"`   // "add" | "remove" | "modify"
	Schema     string `json:"schema"`
	Table      string `json:"table"`
	ObjectName string `json:"objectName"`
	SourceDef  string `json:"sourceDef,omitempty"`
	TargetDef  string `json:"targetDef,omitempty"`
	SafeDDL    string `json:"safeDdl,omitempty"`
	IsBreaking bool   `json:"isBreaking,omitempty"`
}

// SchemaDiffReport holds the full comparison between Source (e.g. DEV/STG) and Target (e.g. STG/PROD).
type SchemaDiffReport struct {
	SourceLabel     string            `json:"sourceLabel"`
	TargetLabel     string            `json:"targetLabel"`
	SourceEnv       string            `json:"sourceEnv,omitempty"`
	TargetEnv       string            `json:"targetEnv,omitempty"`
	Summary         SchemaDiffSummary `json:"summary"`
	Items           []SchemaDiffItem  `json:"items"`
	CombinedSafeSQL string            `json:"combinedSafeSql"`
}

type pgColumnMeta struct {
	Name       string
	DataType   string
	IsNullable bool
	DefaultVal string
}

type pgIndexMeta struct {
	Schema string
	Table  string
	Name   string
	Def    string
}

type pgConstraintMeta struct {
	Schema string
	Table  string
	Name   string
	Type   string
	Def    string
}

type pgSchemaSnapshot struct {
	Tables      map[string][]pgColumnMeta
	Indexes     map[string]pgIndexMeta
	Constraints map[string]pgConstraintMeta
}

func openTempPostgresForDiff(ctx context.Context, cfg ConnectionConfig) (*sql.DB, *SSHTunnel, error) {
	var tun *SSHTunnel
	if cfg.SSHTunnel != nil && cfg.SSHTunnel.Enabled {
		port := cfg.Port
		if port <= 0 {
			port = 5432
		}
		t, err := StartSSHTunnel(ctx, *cfg.SSHTunnel, cfg.Server, port)
		if err != nil {
			return nil, nil, err
		}
		tun = t
		cfg.Server = "127.0.0.1"
		cfg.Port = tun.LocalPort
	}
	if cfg.TimeoutSeconds <= 0 {
		cfg.TimeoutSeconds = 8
	}
	db, _, err := openAndPingPostgres(ctx, cfg, "PlanIQ-SchemaDiff")
	if err != nil {
		if tun != nil {
			tun.Close()
		}
		return nil, nil, err
	}
	return db, tun, nil
}

func formatPGColumnType(dataType, udtName string, charMax, numPrec, numScale sql.NullInt64) string {
	dt := strings.ToLower(strings.TrimSpace(dataType))
	switch dt {
	case "character varying":
		if charMax.Valid && charMax.Int64 > 0 {
			return fmt.Sprintf("varchar(%d)", charMax.Int64)
		}
		return "varchar"
	case "character":
		if charMax.Valid && charMax.Int64 > 0 {
			return fmt.Sprintf("char(%d)", charMax.Int64)
		}
		return "char"
	case "numeric", "decimal":
		if numPrec.Valid && numScale.Valid {
			return fmt.Sprintf("numeric(%d,%d)", numPrec.Int64, numScale.Int64)
		}
		if numPrec.Valid {
			return fmt.Sprintf("numeric(%d)", numPrec.Int64)
		}
		return "numeric"
	case "timestamp with time zone":
		return "timestamptz"
	case "timestamp without time zone":
		return "timestamp"
	case "user-defined", "array":
		if udtName != "" {
			return udtName
		}
	}
	if dt == "" {
		return udtName
	}
	return dt
}

func quoteIdentPG(s string) string {
	return `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
}

func qualifyTablePG(schema, table string) string {
	return quoteIdentPG(schema) + "." + quoteIdentPG(table)
}

func snapshotPostgresSchema(ctx context.Context, db *sql.DB) (*pgSchemaSnapshot, error) {
	snap := &pgSchemaSnapshot{
		Tables:      make(map[string][]pgColumnMeta),
		Indexes:     make(map[string]pgIndexMeta),
		Constraints: make(map[string]pgConstraintMeta),
	}

	// 1. Base tables + columns
	tblRows, err := db.QueryContext(ctx, `
		SELECT t.table_schema, t.table_name,
		       COALESCE(c.column_name, ''),
		       COALESCE(c.data_type, ''),
		       COALESCE(c.udt_name, ''),
		       c.character_maximum_length,
		       c.numeric_precision,
		       c.numeric_scale,
		       COALESCE(c.is_nullable, 'YES'),
		       COALESCE(c.column_default, '')
		FROM information_schema.tables t
		LEFT JOIN information_schema.columns c
		  ON c.table_schema = t.table_schema AND c.table_name = t.table_name
		WHERE t.table_type = 'BASE TABLE'
		  AND t.table_schema NOT IN ('pg_catalog', 'information_schema')
		  AND t.table_schema NOT LIKE 'pg_toast%'
		ORDER BY t.table_schema, t.table_name, c.ordinal_position;
	`)
	if err != nil {
		return nil, fmt.Errorf("query tables/columns: %w", err)
	}
	defer tblRows.Close()

	for tblRows.Next() {
		var schema, table, colName, dataType, udtName, isNull, defVal string
		var charMax, numPrec, numScale sql.NullInt64
		if err := tblRows.Scan(&schema, &table, &colName, &dataType, &udtName, &charMax, &numPrec, &numScale, &isNull, &defVal); err != nil {
			continue
		}
		key := schema + "." + table
		if _, ok := snap.Tables[key]; !ok {
			snap.Tables[key] = []pgColumnMeta{}
		}
		if colName != "" {
			snap.Tables[key] = append(snap.Tables[key], pgColumnMeta{
				Name:       colName,
				DataType:   formatPGColumnType(dataType, udtName, charMax, numPrec, numScale),
				IsNullable: strings.EqualFold(isNull, "YES"),
				DefaultVal: defVal,
			})
		}
	}

	// 2. Indexes
	idxRows, err := db.QueryContext(ctx, `
		SELECT schemaname, tablename, indexname, indexdef
		FROM pg_indexes
		WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
		  AND schemaname NOT LIKE 'pg_toast%'
		ORDER BY schemaname, tablename, indexname;
	`)
	if err != nil {
		return nil, fmt.Errorf("query indexes: %w", err)
	}
	defer idxRows.Close()

	for idxRows.Next() {
		var s, t, n, d string
		if err := idxRows.Scan(&s, &t, &n, &d); err != nil {
			continue
		}
		key := s + "." + t + "." + n
		snap.Indexes[key] = pgIndexMeta{Schema: s, Table: t, Name: n, Def: d}
	}

	// 3. Constraints (PK, UNIQUE, FK, CHECK)
	conRows, err := db.QueryContext(ctx, `
		SELECT n.nspname, cls.relname, c.conname, c.contype::text, pg_get_constraintdef(c.oid, true)
		FROM pg_constraint c
		JOIN pg_class cls ON cls.oid = c.conrelid
		JOIN pg_namespace n ON n.oid = cls.relnamespace
		WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
		  AND n.nspname NOT LIKE 'pg_toast%'
		  AND c.contype IN ('p', 'u', 'f', 'c')
		ORDER BY n.nspname, cls.relname, c.conname;
	`)
	if err != nil {
		return nil, fmt.Errorf("query constraints: %w", err)
	}
	defer conRows.Close()

	for conRows.Next() {
		var s, t, n, tp, d string
		if err := conRows.Scan(&s, &t, &n, &tp, &d); err != nil {
			continue
		}
		key := s + "." + t + "." + n
		snap.Constraints[key] = pgConstraintMeta{Schema: s, Table: t, Name: n, Type: tp, Def: d}
	}

	return snap, nil
}

func formatColumnDef(c pgColumnMeta) string {
	var b strings.Builder
	b.WriteString(quoteIdentPG(c.Name))
	b.WriteString(" ")
	b.WriteString(c.DataType)
	if !c.IsNullable {
		b.WriteString(" NOT NULL")
	}
	if c.DefaultVal != "" {
		b.WriteString(" DEFAULT ")
		b.WriteString(c.DefaultVal)
	}
	return b.String()
}

func splitSchemaTable(key string) (string, string) {
	parts := strings.SplitN(key, ".", 2)
	if len(parts) == 2 {
		return parts[0], parts[1]
	}
	return "public", key
}

// ComparePostgresSchemas compares Source -> Target and generates non-destructive migration DDL.
func ComparePostgresSchemas(
	ctx context.Context,
	sourceLabel, targetLabel, sourceEnv, targetEnv string,
	sourceCfg, targetCfg ConnectionConfig,
) (*SchemaDiffReport, error) {
	srcDB, srcTun, err := openTempPostgresForDiff(ctx, sourceCfg)
	if err != nil {
		return nil, fmt.Errorf("connect source (%s): %w", sourceLabel, err)
	}
	defer func() {
		_ = srcDB.Close()
		if srcTun != nil {
			srcTun.Close()
		}
	}()

	tgtDB, tgtTun, err := openTempPostgresForDiff(ctx, targetCfg)
	if err != nil {
		return nil, fmt.Errorf("connect target (%s): %w", targetLabel, err)
	}
	defer func() {
		_ = tgtDB.Close()
		if tgtTun != nil {
			tgtTun.Close()
		}
	}()

	srcSnap, err := snapshotPostgresSchema(ctx, srcDB)
	if err != nil {
		return nil, fmt.Errorf("inspect source schema: %w", err)
	}
	tgtSnap, err := snapshotPostgresSchema(ctx, tgtDB)
	if err != nil {
		return nil, fmt.Errorf("inspect target schema: %w", err)
	}

	report := &SchemaDiffReport{
		SourceLabel: sourceLabel,
		TargetLabel: targetLabel,
		SourceEnv:   sourceEnv,
		TargetEnv:   targetEnv,
		Items:       []SchemaDiffItem{},
	}

	var safeStmts []string
	var reviewStmts []string

	// Sort all table keys deterministically
	tableKeysMap := make(map[string]bool)
	for k := range srcSnap.Tables {
		tableKeysMap[k] = true
	}
	for k := range tgtSnap.Tables {
		tableKeysMap[k] = true
	}
	var tableKeys []string
	for k := range tableKeysMap {
		tableKeys = append(tableKeys, k)
	}
	sort.Strings(tableKeys)

	for _, key := range tableKeys {
		schema, table := splitSchemaTable(key)
		srcCols, inSrc := srcSnap.Tables[key]
		tgtCols, inTgt := tgtSnap.Tables[key]
		qTable := qualifyTablePG(schema, table)

		if inSrc && !inTgt {
			report.Summary.TablesAdded++
			var colLines []string
			for _, c := range srcCols {
				colLines = append(colLines, "    "+formatColumnDef(c))
			}
			ddl := fmt.Sprintf("CREATE TABLE IF NOT EXISTS %s (\n%s\n);", qTable, strings.Join(colLines, ",\n"))
			safeStmts = append(safeStmts, ddl)
			report.Items = append(report.Items, SchemaDiffItem{
				Category:   "table",
				Action:     "add",
				Schema:     schema,
				Table:      table,
				ObjectName: table,
				SourceDef:  fmt.Sprintf("%d columns", len(srcCols)),
				SafeDDL:    ddl,
			})
			continue
		}

		if !inSrc && inTgt {
			report.Summary.TablesRemoved++
			hint := fmt.Sprintf("-- [REVIEW BEFORE RUNNING] DROP TABLE IF EXISTS %s;", qTable)
			reviewStmts = append(reviewStmts, hint)
			report.Items = append(report.Items, SchemaDiffItem{
				Category:   "table",
				Action:     "remove",
				Schema:     schema,
				Table:      table,
				ObjectName: table,
				TargetDef:  fmt.Sprintf("%d columns", len(tgtCols)),
				SafeDDL:    hint,
				IsBreaking: true,
			})
			continue
		}

		// Both exist: compare columns
		srcMap := make(map[string]pgColumnMeta)
		for _, c := range srcCols {
			srcMap[c.Name] = c
		}
		tgtMap := make(map[string]pgColumnMeta)
		for _, c := range tgtCols {
			tgtMap[c.Name] = c
		}

		tableChanged := false
		for _, c := range srcCols {
			tc, exists := tgtMap[c.Name]
			if !exists {
				tableChanged = true
				ddl := fmt.Sprintf("ALTER TABLE %s ADD COLUMN IF NOT EXISTS %s;", qTable, formatColumnDef(c))
				safeStmts = append(safeStmts, ddl)
				report.Items = append(report.Items, SchemaDiffItem{
					Category:   "column",
					Action:     "add",
					Schema:     schema,
					Table:      table,
					ObjectName: c.Name,
					SourceDef:  formatColumnDef(c),
					SafeDDL:    ddl,
				})
			} else if c.DataType != tc.DataType || c.IsNullable != tc.IsNullable {
				tableChanged = true
				hint := fmt.Sprintf("-- [REVIEW] Column %s.%s differs: source=(%s) target=(%s)", qTable, quoteIdentPG(c.Name), formatColumnDef(c), formatColumnDef(tc))
				reviewStmts = append(reviewStmts, hint)
				report.Items = append(report.Items, SchemaDiffItem{
					Category:   "column",
					Action:     "modify",
					Schema:     schema,
					Table:      table,
					ObjectName: c.Name,
					SourceDef:  formatColumnDef(c),
					TargetDef:  formatColumnDef(tc),
					SafeDDL:    hint,
					IsBreaking: true,
				})
			}
		}
		for _, tc := range tgtCols {
			if _, exists := srcMap[tc.Name]; !exists {
				tableChanged = true
				hint := fmt.Sprintf("-- [REVIEW BEFORE RUNNING] ALTER TABLE %s DROP COLUMN IF EXISTS %s;", qTable, quoteIdentPG(tc.Name))
				reviewStmts = append(reviewStmts, hint)
				report.Items = append(report.Items, SchemaDiffItem{
					Category:   "column",
					Action:     "remove",
					Schema:     schema,
					Table:      table,
					ObjectName: tc.Name,
					TargetDef:  formatColumnDef(tc),
					SafeDDL:    hint,
					IsBreaking: true,
				})
			}
		}
		if tableChanged {
			report.Summary.TablesModified++
		}
	}

	// Compare Indexes
	idxKeysMap := make(map[string]bool)
	for k := range srcSnap.Indexes {
		idxKeysMap[k] = true
	}
	for k := range tgtSnap.Indexes {
		idxKeysMap[k] = true
	}
	var idxKeys []string
	for k := range idxKeysMap {
		idxKeys = append(idxKeys, k)
	}
	sort.Strings(idxKeys)

	for _, k := range idxKeys {
		si, inSrc := srcSnap.Indexes[k]
		ti, inTgt := tgtSnap.Indexes[k]
		if inSrc && !inTgt {
			report.Summary.IndexesAdded++
			ddl := strings.TrimSpace(si.Def)
			if !strings.HasSuffix(ddl, ";") {
				ddl += ";"
			}
			safeStmts = append(safeStmts, ddl)
			report.Items = append(report.Items, SchemaDiffItem{
				Category:   "index",
				Action:     "add",
				Schema:     si.Schema,
				Table:      si.Table,
				ObjectName: si.Name,
				SourceDef:  si.Def,
				SafeDDL:    ddl,
			})
		} else if !inSrc && inTgt {
			report.Summary.IndexesRemoved++
			hint := fmt.Sprintf("-- [REVIEW BEFORE RUNNING] DROP INDEX IF EXISTS %s.%s;", quoteIdentPG(ti.Schema), quoteIdentPG(ti.Name))
			reviewStmts = append(reviewStmts, hint)
			report.Items = append(report.Items, SchemaDiffItem{
				Category:   "index",
				Action:     "remove",
				Schema:     ti.Schema,
				Table:      ti.Table,
				ObjectName: ti.Name,
				TargetDef:  ti.Def,
				SafeDDL:    hint,
				IsBreaking: true,
			})
		} else if si.Def != ti.Def {
			report.Summary.IndexesChanged++
			hint := fmt.Sprintf("-- [REVIEW] Index %s.%s definition differs:\n-- Source: %s\n-- Target: %s", quoteIdentPG(si.Schema), quoteIdentPG(si.Name), si.Def, ti.Def)
			reviewStmts = append(reviewStmts, hint)
			report.Items = append(report.Items, SchemaDiffItem{
				Category:   "index",
				Action:     "modify",
				Schema:     si.Schema,
				Table:      si.Table,
				ObjectName: si.Name,
				SourceDef:  si.Def,
				TargetDef:  ti.Def,
				SafeDDL:    hint,
				IsBreaking: true,
			})
		}
	}

	// Compare Constraints
	conKeysMap := make(map[string]bool)
	for k := range srcSnap.Constraints {
		conKeysMap[k] = true
	}
	for k := range tgtSnap.Constraints {
		conKeysMap[k] = true
	}
	var conKeys []string
	for k := range conKeysMap {
		conKeys = append(conKeys, k)
	}
	sort.Strings(conKeys)

	for _, k := range conKeys {
		sc, inSrc := srcSnap.Constraints[k]
		tc, inTgt := tgtSnap.Constraints[k]
		if inSrc && !inTgt {
			report.Summary.ConstraintsAdded++
			ddl := fmt.Sprintf("ALTER TABLE %s ADD CONSTRAINT %s %s;", qualifyTablePG(sc.Schema, sc.Table), quoteIdentPG(sc.Name), sc.Def)
			safeStmts = append(safeStmts, ddl)
			report.Items = append(report.Items, SchemaDiffItem{
				Category:   "constraint",
				Action:     "add",
				Schema:     sc.Schema,
				Table:      sc.Table,
				ObjectName: sc.Name,
				SourceDef:  sc.Def,
				SafeDDL:    ddl,
			})
		} else if !inSrc && inTgt {
			report.Summary.ConstraintsRemoved++
			hint := fmt.Sprintf("-- [REVIEW BEFORE RUNNING] ALTER TABLE %s DROP CONSTRAINT IF EXISTS %s;", qualifyTablePG(tc.Schema, tc.Table), quoteIdentPG(tc.Name))
			reviewStmts = append(reviewStmts, hint)
			report.Items = append(report.Items, SchemaDiffItem{
				Category:   "constraint",
				Action:     "remove",
				Schema:     tc.Schema,
				Table:      tc.Table,
				ObjectName: tc.Name,
				TargetDef:  tc.Def,
				SafeDDL:    hint,
				IsBreaking: true,
			})
		} else if sc.Def != tc.Def {
			report.Summary.ConstraintsChanged++
			hint := fmt.Sprintf("-- [REVIEW] Constraint %s on %s differs:\n-- Source: %s\n-- Target: %s", quoteIdentPG(sc.Name), qualifyTablePG(sc.Schema, sc.Table), sc.Def, tc.Def)
			reviewStmts = append(reviewStmts, hint)
			report.Items = append(report.Items, SchemaDiffItem{
				Category:   "constraint",
				Action:     "modify",
				Schema:     sc.Schema,
				Table:      sc.Table,
				ObjectName: sc.Name,
				SourceDef:  sc.Def,
				TargetDef:  tc.Def,
				SafeDDL:    hint,
				IsBreaking: true,
			})
		}
	}

	var combined strings.Builder
	combined.WriteString(fmt.Sprintf("-- PlanIQ Safe Migration Preview: %s -> %s\n", sourceLabel, targetLabel))
	combined.WriteString("-- Generated non-destructive DDL. Always review before executing on PROD.\n\n")
	if len(safeStmts) == 0 && len(reviewStmts) == 0 {
		combined.WriteString("-- No schema differences detected.\n")
	} else {
		if len(safeStmts) > 0 {
			combined.WriteString("BEGIN;\n\n")
			combined.WriteString(strings.Join(safeStmts, "\n\n"))
			combined.WriteString("\n\nCOMMIT;\n")
		}
		if len(reviewStmts) > 0 {
			combined.WriteString("\n-- ============================================================\n")
			combined.WriteString("-- Breaking / Destructive Differences (Commented for Safety)\n")
			combined.WriteString("-- ============================================================\n")
			combined.WriteString(strings.Join(reviewStmts, "\n"))
			combined.WriteString("\n")
		}
	}
	report.CombinedSafeSQL = combined.String()

	return report, nil
}
