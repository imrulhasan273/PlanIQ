package livedb

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"
)

// ─────────────────────────────────────────────────────────────────────────────
// PostgreSQL RBAC-Aware ER & Schema Map
// Introspects pg_class, pg_attribute, pg_constraint, pg_index, pg_policy, and
// effective role/column privileges (PostgreSQL 12–19, zero extensions required).
// ─────────────────────────────────────────────────────────────────────────────

// PgERColumn represents a table column with constraints, index flags, and role privileges.
type PgERColumn struct {
	Ordinal       int    `json:"ordinal"`
	Name          string `json:"name"`
	DataType      string `json:"dataType"`
	IsNullable    bool   `json:"isNullable"`
	DefaultVal    string `json:"defaultVal,omitempty"`
	IsPK          bool   `json:"isPk"`
	IsFK          bool   `json:"isFk"`
	IsUnique      bool   `json:"isUnique"`
	IsIndexed     bool   `json:"isIndexed"`
	Comment       string `json:"comment,omitempty"`
	RoleCanSelect bool   `json:"roleCanSelect"`
	RoleCanInsert bool   `json:"roleCanInsert"`
	RoleCanUpdate bool   `json:"roleCanUpdate"`
}

// PgERIndex describes an index attached to a table.
type PgERIndex struct {
	Name       string   `json:"name"`
	IsUnique   bool     `json:"isUnique"`
	IsPrimary  bool     `json:"isPrimary"`
	Method     string   `json:"method"`
	Columns    []string `json:"columns"`
	Definition string   `json:"definition"`
}

// PgERTable represents a table node in the ER graph along with RBAC posture.
type PgERTable struct {
	ID               string       `json:"id"` // schema.table
	Schema           string       `json:"schema"`
	Name             string       `json:"name"`
	Kind             string       `json:"kind"` // BASE TABLE | PARTITIONED TABLE | FOREIGN TABLE
	Owner            string       `json:"owner"`
	RowEstimate      int64        `json:"rowEstimate"`
	SizeBytes        int64        `json:"sizeBytes"`
	Comment          string       `json:"comment,omitempty"`
	RLSEnabled       bool         `json:"rlsEnabled"`
	ForceRLS         bool         `json:"forceRls"`
	RLSPolicyCount   int          `json:"rlsPolicyCount"`
	HasPK            bool         `json:"hasPk"`
	IsJunctionTable  bool         `json:"isJunctionTable"`
	PartitionCount   int          `json:"partitionCount"`
	Columns          []PgERColumn `json:"columns"`
	Indexes          []PgERIndex  `json:"indexes"`
	CheckConstraints []string     `json:"checkConstraints"`
	RoleAccessLevel  string       `json:"roleAccessLevel"` // read_write | read_only | partial | none | owner_or_super
	RolePrivileges   []string     `json:"rolePrivileges"`
	HasColumnPrivs   bool         `json:"hasColumnPrivs"`
	DependencyGaps   []string     `json:"dependencyGaps,omitempty"`
}

// PgERRelation represents a foreign key relationship with exact Crow's Foot cardinality.
type PgERRelation struct {
	ID             string   `json:"id"`
	ConstraintName string   `json:"constraintName"`
	SourceTable    string   `json:"sourceTable"` // child table (FK holder)
	TargetTable    string   `json:"targetTable"` // parent table (referenced PK/UQ)
	SourceColumns  []string `json:"sourceColumns"`
	TargetColumns  []string `json:"targetColumns"`
	Cardinality    string   `json:"cardinality"` // "1:1" | "1:N" | "0..1:N"
	IsSelfRef      bool     `json:"isSelfRef"`
	IsNullableFK   bool     `json:"isNullableFk"`
	IsUniqueFK     bool     `json:"isUniqueFk"`
	IsIndexedFK    bool     `json:"isIndexedFk"`
	OnDelete       string   `json:"onDelete"`
	OnUpdate       string   `json:"onUpdate"`
}

// PgERGraph is the full ER / Schema Map payload returned to the RBAC Studio frontend.
type PgERGraph struct {
	Database           string         `json:"database"`
	RoleName           string         `json:"roleName"`
	RoleIsSuperuser    bool           `json:"roleIsSuperuser"`
	Schemas            []string       `json:"schemas"`
	Tables             []PgERTable    `json:"tables"`
	Relations          []PgERRelation `json:"relations"`
	UnindexedFKCount   int            `json:"unindexedFkCount"`
	NoPKTableCount     int            `json:"noPkTableCount"`
	DependencyGapCount int            `json:"dependencyGapCount"`
}

func pgFkActionLabel(code string) string {
	switch strings.ToLower(strings.TrimSpace(code)) {
	case "c":
		return "CASCADE"
	case "r":
		return "RESTRICT"
	case "n":
		return "SET NULL"
	case "d":
		return "SET DEFAULT"
	default:
		return "NO ACTION"
	}
}

// PgGetSchemaERGraph introspects the active RBAC target database's schema catalog
// and overlays effective table/column permissions for roleName.
func (c *Client) PgGetSchemaERGraph(ctx context.Context, roleName string) (*PgERGraph, error) {
	c.mu.RLock()
	db := c.getRbacDBLocked()
	c.mu.RUnlock()
	if db == nil {
		return nil, fmt.Errorf("no active database connection")
	}

	qCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()

	var dbName string
	if err := db.QueryRowContext(qCtx, `SELECT current_database();`).Scan(&dbName); err != nil {
		return nil, fmt.Errorf("PgGetSchemaERGraph current_database: %w", err)
	}

	role := strings.TrimSpace(roleName)
	roleValid := false
	roleSuper := false
	if role != "" {
		err := db.QueryRowContext(qCtx, `SELECT rolsuper FROM pg_roles WHERE rolname = $1;`, role).Scan(&roleSuper)
		if err == nil {
			roleValid = true
		}
	}

	graph := &PgERGraph{
		Database:        dbName,
		RoleName:        role,
		RoleIsSuperuser: roleSuper,
		Schemas:         []string{},
		Tables:          []PgERTable{},
		Relations:       []PgERRelation{},
	}

	// 1. Load non-system tables (skip child partitions to keep graph clean; report PartitionCount on parent)
	const tblSQL = `
SELECT
	n.nspname || '.' || c.relname AS id,
	n.nspname AS schema_name,
	c.relname AS table_name,
	CASE c.relkind
		WHEN 'p' THEN 'PARTITIONED TABLE'
		WHEN 'f' THEN 'FOREIGN TABLE'
		ELSE 'BASE TABLE'
	END AS table_kind,
	pg_get_userbyid(c.relowner) AS owner,
	GREATEST(COALESCE(c.reltuples::bigint, 0), 0) AS row_est,
	CASE WHEN c.relkind = 'f' THEN 0 ELSE COALESCE(pg_total_relation_size(c.oid), 0) END AS size_bytes,
	COALESCE(obj_description(c.oid, 'pg_class'), '') AS comment,
	c.relrowsecurity,
	c.relforcerowsecurity,
	(SELECT COUNT(*)::int FROM pg_policy pol WHERE pol.polrelid = c.oid) AS pol_cnt,
	(SELECT COUNT(*)::int FROM pg_inherits inh WHERE inh.inhparent = c.oid) AS part_cnt,
	CASE WHEN $1 <> '' AND $2 THEN has_table_privilege($1, c.oid, 'SELECT') ELSE false END,
	CASE WHEN $1 <> '' AND $2 THEN has_table_privilege($1, c.oid, 'INSERT') ELSE false END,
	CASE WHEN $1 <> '' AND $2 THEN has_table_privilege($1, c.oid, 'UPDATE') ELSE false END,
	CASE WHEN $1 <> '' AND $2 THEN has_table_privilege($1, c.oid, 'DELETE') ELSE false END,
	CASE WHEN $1 <> '' AND $2 THEN has_table_privilege($1, c.oid, 'TRUNCATE') ELSE false END,
	CASE WHEN $1 <> '' AND $2 THEN has_table_privilege($1, c.oid, 'REFERENCES') ELSE false END,
	CASE WHEN $1 <> '' AND $2 THEN has_table_privilege($1, c.oid, 'TRIGGER') ELSE false END
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'f')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg_toast%'
  AND n.nspname NOT LIKE 'pg_temp%'
  AND NOT EXISTS (
    SELECT 1 FROM pg_inherits child_inh WHERE child_inh.inhrelid = c.oid
  )
ORDER BY n.nspname, c.relname;`

	tblRows, err := db.QueryContext(qCtx, tblSQL, role, roleValid)
	if err != nil {
		return nil, fmt.Errorf("PgGetSchemaERGraph tables: %w", err)
	}
	defer tblRows.Close()

	tableIndexByID := make(map[string]int)
	schemaSet := make(map[string]bool)

	for tblRows.Next() {
		var t PgERTable
		var canSel, canIns, canUpd, canDel, canTrn, canRef, canTrg bool
		if err := tblRows.Scan(
			&t.ID, &t.Schema, &t.Name, &t.Kind, &t.Owner,
			&t.RowEstimate, &t.SizeBytes, &t.Comment,
			&t.RLSEnabled, &t.ForceRLS, &t.RLSPolicyCount, &t.PartitionCount,
			&canSel, &canIns, &canUpd, &canDel, &canTrn, &canRef, &canTrg,
		); err != nil {
			return nil, fmt.Errorf("PgGetSchemaERGraph scan table: %w", err)
		}
		t.Columns = []PgERColumn{}
		t.Indexes = []PgERIndex{}
		t.CheckConstraints = []string{}
		t.RolePrivileges = []string{}

		if canSel {
			t.RolePrivileges = append(t.RolePrivileges, "SELECT")
		}
		if canIns {
			t.RolePrivileges = append(t.RolePrivileges, "INSERT")
		}
		if canUpd {
			t.RolePrivileges = append(t.RolePrivileges, "UPDATE")
		}
		if canDel {
			t.RolePrivileges = append(t.RolePrivileges, "DELETE")
		}
		if canTrn {
			t.RolePrivileges = append(t.RolePrivileges, "TRUNCATE")
		}
		if canRef {
			t.RolePrivileges = append(t.RolePrivileges, "REFERENCES")
		}
		if canTrg {
			t.RolePrivileges = append(t.RolePrivileges, "TRIGGER")
		}

		isOwnerOrSuper := roleValid && (roleSuper || t.Owner == role)
		if isOwnerOrSuper {
			t.RoleAccessLevel = "owner_or_super"
		} else if canIns || canUpd || canDel {
			t.RoleAccessLevel = "read_write"
		} else if canSel {
			if t.RLSEnabled {
				t.RoleAccessLevel = "partial"
			} else {
				t.RoleAccessLevel = "read_only"
			}
		} else {
			t.RoleAccessLevel = "none"
		}

		schemaSet[t.Schema] = true
		tableIndexByID[t.ID] = len(graph.Tables)
		graph.Tables = append(graph.Tables, t)
	}
	if err := tblRows.Err(); err != nil {
		return nil, fmt.Errorf("PgGetSchemaERGraph tables iter: %w", err)
	}

	// 2. Load columns + effective column-level privileges
	const colSQL = `
SELECT
	n.nspname || '.' || c.relname AS tbl_id,
	a.attnum,
	a.attname,
	format_type(a.atttypid, a.atttypmod) AS data_type,
	NOT a.attnotnull AS is_nullable,
	COALESCE(pg_get_expr(ad.adbin, ad.adrelid), '') AS def_val,
	COALESCE(col_description(c.oid, a.attnum), '') AS comment,
	CASE WHEN $1 <> '' AND $2 THEN has_column_privilege($1, c.oid, a.attnum, 'SELECT') ELSE false END,
	CASE WHEN $1 <> '' AND $2 THEN has_column_privilege($1, c.oid, a.attnum, 'INSERT') ELSE false END,
	CASE WHEN $1 <> '' AND $2 THEN has_column_privilege($1, c.oid, a.attnum, 'UPDATE') ELSE false END
FROM pg_attribute a
JOIN pg_class c ON c.oid = a.attrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
WHERE c.relkind IN ('r', 'p', 'f')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg_toast%'
  AND n.nspname NOT LIKE 'pg_temp%'
  AND a.attnum > 0
  AND NOT a.attisdropped
ORDER BY n.nspname, c.relname, a.attnum;`

	colRows, err := db.QueryContext(qCtx, colSQL, role, roleValid)
	if err != nil {
		return nil, fmt.Errorf("PgGetSchemaERGraph columns: %w", err)
	}
	defer colRows.Close()

	for colRows.Next() {
		var tblID string
		var col PgERColumn
		if err := colRows.Scan(
			&tblID, &col.Ordinal, &col.Name, &col.DataType, &col.IsNullable,
			&col.DefaultVal, &col.Comment, &col.RoleCanSelect, &col.RoleCanInsert, &col.RoleCanUpdate,
		); err != nil {
			continue
		}
		idx, ok := tableIndexByID[tblID]
		if !ok {
			continue
		}
		t := &graph.Tables[idx]
		if t.RoleAccessLevel == "none" && (col.RoleCanSelect || col.RoleCanInsert || col.RoleCanUpdate) {
			t.HasColumnPrivs = true
			t.RoleAccessLevel = "partial"
		}
		t.Columns = append(t.Columns, col)
	}

	// 3. Load Indexes (for PK, UQ, IsIndexed, and Unindexed FK matching)
	const idxSQL = `
SELECT
	n.nspname || '.' || t.relname AS tbl_id,
	ic.relname AS idx_name,
	i.indisunique,
	i.indisprimary,
	COALESCE(am.amname, 'btree') AS method,
	COALESCE(
		ARRAY(
			SELECT COALESCE(a.attname, '')
			FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
			LEFT JOIN pg_attribute a
			  ON a.attrelid = i.indrelid AND a.attnum = k.attnum
			ORDER BY k.ord
		),
		'{}'::text[]
	) AS idx_cols,
	pg_get_indexdef(i.indexrelid) AS idx_def
FROM pg_index i
JOIN pg_class t ON t.oid = i.indrelid
JOIN pg_namespace n ON n.oid = t.relnamespace
JOIN pg_class ic ON ic.oid = i.indexrelid
JOIN pg_am am ON am.oid = ic.relam
WHERE t.relkind IN ('r', 'p')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg_toast%'
  AND i.indisvalid
ORDER BY n.nspname, t.relname, i.indisprimary DESC, ic.relname;`

	idxRows, err := db.QueryContext(qCtx, idxSQL)
	if err == nil {
		defer idxRows.Close()
		for idxRows.Next() {
			var tblID string
			var ix PgERIndex
			var cols []string
			if err := idxRows.Scan(
				&tblID, &ix.Name, &ix.IsUnique, &ix.IsPrimary, &ix.Method, pgArray(&cols), &ix.Definition,
			); err != nil {
				continue
			}
			cleanCols := make([]string, 0, len(cols))
			for _, cn := range cols {
				if cn != "" {
					cleanCols = append(cleanCols, cn)
				}
			}
			ix.Columns = cleanCols
			tIdx, ok := tableIndexByID[tblID]
			if !ok {
				continue
			}
			graph.Tables[tIdx].Indexes = append(graph.Tables[tIdx].Indexes, ix)
		}
	}

	// 4. Load Constraints (PK, UNIQUE, CHECK, FOREIGN KEY)
	const conSQL = `
SELECT
	c.conname,
	c.contype::text,
	ns.nspname || '.' || cls.relname AS src_table,
	COALESCE(nf.nspname || '.' || clf.relname, '') AS tgt_table,
	COALESCE(
		ARRAY(
			SELECT a.attname
			FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
			JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
			ORDER BY k.ord
		),
		'{}'::text[]
	) AS src_cols,
	COALESCE(
		ARRAY(
			SELECT a.attname
			FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
			JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum
			ORDER BY k.ord
		),
		'{}'::text[]
	) AS tgt_cols,
	COALESCE(c.confdeltype::text, 'a'),
	COALESCE(c.confupdtype::text, 'a'),
	pg_get_constraintdef(c.oid, true) AS con_def
FROM pg_constraint c
JOIN pg_class cls ON cls.oid = c.conrelid
JOIN pg_namespace ns ON ns.oid = cls.relnamespace
LEFT JOIN pg_class clf ON clf.oid = c.confrelid
LEFT JOIN pg_namespace nf ON nf.oid = clf.relnamespace
WHERE ns.nspname NOT IN ('pg_catalog', 'information_schema')
  AND ns.nspname NOT LIKE 'pg_toast%'
  AND c.contype IN ('p', 'u', 'f', 'c')
ORDER BY ns.nspname, cls.relname, c.conname;`

	conRows, err := db.QueryContext(qCtx, conSQL)
	if err != nil {
		return nil, fmt.Errorf("PgGetSchemaERGraph constraints: %w", err)
	}
	defer conRows.Close()

	uniqueColsByTable := make(map[string][][]string)
	pkColsByTable := make(map[string][]string)

	for conRows.Next() {
		var conName, conType, srcTbl, tgtTbl, delCode, updCode, conDef string
		var srcCols, tgtCols []string
		if err := conRows.Scan(
			&conName, &conType, &srcTbl, &tgtTbl,
			pgArray(&srcCols), pgArray(&tgtCols),
			&delCode, &updCode, &conDef,
		); err != nil {
			continue
		}
		tIdx, ok := tableIndexByID[srcTbl]
		if !ok {
			continue
		}

		switch conType {
		case "p":
			graph.Tables[tIdx].HasPK = true
			pkColsByTable[srcTbl] = append([]string{}, srcCols...)
			pkSet := sliceToSet(srcCols)
			for ci := range graph.Tables[tIdx].Columns {
				if pkSet[graph.Tables[tIdx].Columns[ci].Name] {
					graph.Tables[tIdx].Columns[ci].IsPK = true
				}
			}
		case "u":
			uniqueColsByTable[srcTbl] = append(uniqueColsByTable[srcTbl], append([]string{}, srcCols...))
			uqSet := sliceToSet(srcCols)
			for ci := range graph.Tables[tIdx].Columns {
				if uqSet[graph.Tables[tIdx].Columns[ci].Name] {
					graph.Tables[tIdx].Columns[ci].IsUnique = true
				}
			}
		case "c":
			graph.Tables[tIdx].CheckConstraints = append(graph.Tables[tIdx].CheckConstraints, fmt.Sprintf("%s: %s", conName, conDef))
		case "f":
			if tgtTbl == "" || len(srcCols) == 0 {
				continue
			}
			// Mark FK columns on child table
			fkSet := sliceToSet(srcCols)
			for ci := range graph.Tables[tIdx].Columns {
				if fkSet[graph.Tables[tIdx].Columns[ci].Name] {
					graph.Tables[tIdx].Columns[ci].IsFK = true
				}
			}
			graph.Relations = append(graph.Relations, PgERRelation{
				ID:             fmt.Sprintf("%s->%s:%s", srcTbl, tgtTbl, conName),
				ConstraintName: conName,
				SourceTable:    srcTbl,
				TargetTable:    tgtTbl,
				SourceColumns:  srcCols,
				TargetColumns:  tgtCols,
				IsSelfRef:      srcTbl == tgtTbl,
				OnDelete:       pgFkActionLabel(delCode),
				OnUpdate:       pgFkActionLabel(updCode),
			})
		}
	}

	schemas := make([]string, 0, len(schemaSet))
	for s := range schemaSet {
		schemas = append(schemas, s)
	}
	sort.Strings(schemas)
	graph.Schemas = schemas

	finalizeERGraph(graph, pkColsByTable, uniqueColsByTable)
	return graph, nil
}

// finalizeERGraph computes exact Crow's Foot cardinality, IsIndexedFK,
// IsJunctionTable, column IsIndexed/IsUnique flags from indexes, and RBAC DependencyGaps.
func finalizeERGraph(
	graph *PgERGraph,
	pkColsByTable map[string][]string,
	uniqueColsByTable map[string][][]string,
) {
	if graph == nil {
		return
	}

	tableIdx := make(map[string]int, len(graph.Tables))
	for i := range graph.Tables {
		t := &graph.Tables[i]
		tableIdx[t.ID] = i

		// Propagate index-level uniqueness & column index flags
		indexedColSet := make(map[string]bool)
		uniqueColSet := make(map[string]bool)
		for _, ix := range t.Indexes {
			for _, c := range ix.Columns {
				indexedColSet[c] = true
			}
			if ix.IsUnique && len(ix.Columns) > 0 {
				uniqueColsByTable[t.ID] = append(uniqueColsByTable[t.ID], ix.Columns)
				for _, c := range ix.Columns {
					uniqueColSet[c] = true
				}
			}
			if ix.IsPrimary {
				t.HasPK = true
				if len(pkColsByTable[t.ID]) == 0 {
					pkColsByTable[t.ID] = append([]string{}, ix.Columns...)
				}
			}
		}

		pkSet := sliceToSet(pkColsByTable[t.ID])
		for ci := range t.Columns {
			colName := t.Columns[ci].Name
			if indexedColSet[colName] {
				t.Columns[ci].IsIndexed = true
			}
			if uniqueColSet[colName] {
				t.Columns[ci].IsUnique = true
			}
			if pkSet[colName] {
				t.Columns[ci].IsPK = true
			}
		}

		if !t.HasPK {
			graph.NoPKTableCount++
		}
	}

	// Evaluate every FK relationship
	fkGroupsByTable := make(map[string][][]string)
	for ri := range graph.Relations {
		rel := &graph.Relations[ri]
		fkGroupsByTable[rel.SourceTable] = append(fkGroupsByTable[rel.SourceTable], rel.SourceColumns)

		childIdx, hasChild := tableIdx[rel.SourceTable]
		isNullable := false
		if hasChild {
			colMap := make(map[string]PgERColumn, len(graph.Tables[childIdx].Columns))
			for _, col := range graph.Tables[childIdx].Columns {
				colMap[col.Name] = col
			}
			for _, sc := range rel.SourceColumns {
				if c, ok := colMap[sc]; ok && c.IsNullable {
					isNullable = true
					break
				}
			}
		}
		rel.IsNullableFK = isNullable

		// Unique FK -> 1:1 if FK columns equal child PK or any UNIQUE constraint/index on child
		isUniqueFK := sameColumnSet(rel.SourceColumns, pkColsByTable[rel.SourceTable])
		if !isUniqueFK {
			for _, uCols := range uniqueColsByTable[rel.SourceTable] {
				if sameColumnSet(rel.SourceColumns, uCols) {
					isUniqueFK = true
					break
				}
			}
		}
		rel.IsUniqueFK = isUniqueFK

		if isUniqueFK {
			rel.Cardinality = "1:1"
		} else if isNullable {
			rel.Cardinality = "0..1:N"
		} else {
			rel.Cardinality = "1:N"
		}

		// Indexed FK check: any index on child table whose leading columns cover rel.SourceColumns
		isIndexedFK := false
		if hasChild {
			for _, ix := range graph.Tables[childIdx].Indexes {
				if indexCoversLeadingCols(ix.Columns, rel.SourceColumns) {
					isIndexedFK = true
					break
				}
			}
		}
		rel.IsIndexedFK = isIndexedFK
		if !isIndexedFK {
			graph.UnindexedFKCount++
		}

		// RBAC Dependency Gap: role has access to child table, but NO access to referenced parent table
		if hasChild {
			if parentIdx, hasParent := tableIdx[rel.TargetTable]; hasParent && rel.SourceTable != rel.TargetTable {
				childLvl := graph.Tables[childIdx].RoleAccessLevel
				parentLvl := graph.Tables[parentIdx].RoleAccessLevel
				if childLvl != "none" && parentLvl == "none" {
					gapMsg := fmt.Sprintf("FK %s references %s, but role lacks SELECT/access on parent", rel.ConstraintName, rel.TargetTable)
					graph.Tables[childIdx].DependencyGaps = append(graph.Tables[childIdx].DependencyGaps, gapMsg)
					graph.DependencyGapCount++
				}
			}
		}
	}

	// Junction (M:N) table heuristic: PK has >=2 columns, table has >=2 FKs,
	// and union of FK columns covers the entire PK.
	for i := range graph.Tables {
		t := &graph.Tables[i]
		pkCols := pkColsByTable[t.ID]
		fks := fkGroupsByTable[t.ID]
		if len(pkCols) >= 2 && len(fks) >= 2 {
			fkUnion := make(map[string]bool)
			for _, group := range fks {
				for _, c := range group {
					fkUnion[c] = true
				}
			}
			allCovered := true
			for _, pkc := range pkCols {
				if !fkUnion[pkc] {
					allCovered = false
					break
				}
			}
			if allCovered {
				t.IsJunctionTable = true
			}
		}
	}
}

func sliceToSet(items []string) map[string]bool {
	m := make(map[string]bool, len(items))
	for _, s := range items {
		m[s] = true
	}
	return m
}

func sameColumnSet(a, b []string) bool {
	if len(a) == 0 || len(a) != len(b) {
		return false
	}
	ma := sliceToSet(a)
	for _, x := range b {
		if !ma[x] {
			return false
		}
	}
	return true
}

func indexCoversLeadingCols(indexCols, fkCols []string) bool {
	if len(fkCols) == 0 || len(indexCols) < len(fkCols) {
		return false
	}
	leadSet := sliceToSet(indexCols[:len(fkCols)])
	for _, fc := range fkCols {
		if !leadSet[fc] {
			return false
		}
	}
	return true
}
