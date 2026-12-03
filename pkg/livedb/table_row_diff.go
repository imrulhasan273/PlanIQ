package livedb

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"sync"
	"time"
)

// PgTableRowDiffRequest requests a row-level primary-key diff between two live PostgreSQL targets.
type PgTableRowDiffRequest struct {
	BaselineTarget PgCompareTargetInput `json:"baselineTarget"`
	Target         PgCompareTargetInput `json:"target"`
	Schema         string               `json:"schema"`
	Table          string               `json:"table"`
	Limit          int                  `json:"limit"`
}

// PgRowDiffModified represents a row with matching PK but differing column values.
type PgRowDiffModified struct {
	Key            string            `json:"key"`
	BaseValues     map[string]string `json:"baseValues"`
	TargetValues   map[string]string `json:"targetValues"`
	ChangedColumns []string          `json:"changedColumns"`
}

// PgTableRowDiffResult contains row-level differences and ready-to-review Sync SQL.
type PgTableRowDiffResult struct {
	Schema          string              `json:"schema"`
	Table           string              `json:"table"`
	BaselineLabel   string              `json:"baselineLabel"`
	TargetLabel     string              `json:"targetLabel"`
	PKColumns       []string            `json:"pkColumns"`
	Columns         []string            `json:"columns"`
	BaseRowCount    int64               `json:"baseRowCount"`
	TargetRowCount  int64               `json:"targetRowCount"`
	SampledLimit    int                 `json:"sampledLimit"`
	Truncated       bool                `json:"truncated"`
	MissingInTarget []map[string]string `json:"missingInTarget"`
	ExtraInTarget   []map[string]string `json:"extraInTarget"`
	ModifiedRows    []PgRowDiffModified `json:"modifiedRows"`
	SyncSQL         string              `json:"syncSql"`
	Error           string              `json:"error,omitempty"`
}

type fetchedTableRows struct {
	pkCols   []string
	cols     []string
	colTypes map[string]string
	rowCount int64
	rows     []map[string]sql.NullString
	order    []string
	byKey    map[string]map[string]sql.NullString
}

func quoteNullLitPG(ns sql.NullString) string {
	if !ns.Valid {
		return "NULL"
	}
	return `'` + strings.ReplaceAll(ns.String, `'`, `''`) + `'`
}

func formatDisplayVal(ns sql.NullString) string {
	if !ns.Valid {
		return "NULL"
	}
	return ns.String
}

func fetchTableForRowDiff(ctx context.Context, db *sql.DB, schema, table string, scanLimit int) (*fetchedTableRows, error) {
	res := &fetchedTableRows{
		colTypes: map[string]string{},
		byKey:    map[string]map[string]sql.NullString{},
	}

	// 1. Fetch primary key columns in key order
	pkQuery := `
		SELECT a.attname
		FROM pg_index i
		JOIN pg_class c ON c.oid = i.indrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
		JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
		WHERE n.nspname = $1 AND c.relname = $2 AND i.indisprimary
		ORDER BY k.ord`
	pkRows, err := db.QueryContext(ctx, pkQuery, schema, table)
	if err != nil {
		return nil, fmt.Errorf("query primary key: %w", err)
	}
	for pkRows.Next() {
		var col string
		if err := pkRows.Scan(&col); err == nil {
			res.pkCols = append(res.pkCols, col)
		}
	}
	_ = pkRows.Close()

	// 2. Fetch columns (non-dropped, attnum > 0)
	colQuery := `
		SELECT a.attname, format_type(a.atttypid, a.atttypmod)
		FROM pg_attribute a
		JOIN pg_class c ON c.oid = a.attrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
		ORDER BY a.attnum`
	colRows, err := db.QueryContext(ctx, colQuery, schema, table)
	if err != nil {
		return nil, fmt.Errorf("query columns: %w", err)
	}
	for colRows.Next() {
		var col, typ string
		if err := colRows.Scan(&col, &typ); err == nil {
			res.cols = append(res.cols, col)
			res.colTypes[col] = typ
		}
	}
	_ = colRows.Close()

	if len(res.cols) == 0 {
		return nil, fmt.Errorf("table %s.%s not found or has no readable columns", schema, table)
	}

	qTable := quoteIdentPG(schema) + "." + quoteIdentPG(table)

	// 3. Exact row count
	if err := db.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+qTable).Scan(&res.rowCount); err != nil {
		return nil, fmt.Errorf("count rows: %w", err)
	}

	if len(res.pkCols) == 0 {
		return res, nil
	}

	// 4. Fetch rows ordered by PK
	selectExprs := make([]string, len(res.cols))
	for i, c := range res.cols {
		selectExprs[i] = quoteIdentPG(c) + "::text"
	}
	orderExprs := make([]string, len(res.pkCols))
	for i, pk := range res.pkCols {
		orderExprs[i] = quoteIdentPG(pk) + " ASC"
	}

	dataQuery := fmt.Sprintf(
		"SELECT %s FROM %s ORDER BY %s LIMIT %d",
		strings.Join(selectExprs, ", "),
		qTable,
		strings.Join(orderExprs, ", "),
		scanLimit,
	)
	dataRows, err := db.QueryContext(ctx, dataQuery)
	if err != nil {
		return nil, fmt.Errorf("fetch rows: %w", err)
	}
	defer dataRows.Close()

	for dataRows.Next() {
		scanArgs := make([]interface{}, len(res.cols))
		holders := make([]sql.NullString, len(res.cols))
		for i := range holders {
			scanArgs[i] = &holders[i]
		}
		if err := dataRows.Scan(scanArgs...); err != nil {
			return nil, fmt.Errorf("scan row: %w", err)
		}
		rowMap := make(map[string]sql.NullString, len(res.cols))
		for i, c := range res.cols {
			rowMap[c] = holders[i]
		}
		pkParts := make([]string, len(res.pkCols))
		for i, pk := range res.pkCols {
			pkParts[i] = formatDisplayVal(rowMap[pk])
		}
		key := strings.Join(pkParts, " | ")
		res.rows = append(res.rows, rowMap)
		res.order = append(res.order, key)
		res.byKey[key] = rowMap
	}
	return res, nil
}

// ComparePgTableRows compares rows between two live PostgreSQL targets using primary keys.
func ComparePgTableRows(ctx context.Context, baseTarget, otherTarget PgCompareResolvedTarget, schema, table string, limit int) (*PgTableRowDiffResult, error) {
	if baseTarget.PreloadedSnapshot != nil || otherTarget.PreloadedSnapshot != nil {
		return nil, fmt.Errorf("row-level data diff requires two live database connections (snapshots store schema only)")
	}
	if limit <= 0 {
		limit = 200
	}
	if limit > 1000 {
		limit = 1000
	}
	scanLimit := 3000
	if limit*10 > scanLimit {
		scanLimit = limit * 10
	}
	if scanLimit > 5000 {
		scanLimit = 5000
	}

	out := &PgTableRowDiffResult{
		Schema:          schema,
		Table:           table,
		BaselineLabel:   baseTarget.Label,
		TargetLabel:     otherTarget.Label,
		SampledLimit:    scanLimit,
		MissingInTarget: []map[string]string{},
		ExtraInTarget:   []map[string]string{},
		ModifiedRows:    []PgRowDiffModified{},
	}

	tCtx, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()

	var baseRes, tgtRes *fetchedTableRows
	var baseErr, tgtErr error
	var wg sync.WaitGroup

	wg.Add(2)
	go func() {
		defer wg.Done()
		db, tun, err := openTempPostgresForDiff(tCtx, baseTarget.Config)
		if err != nil {
			baseErr = err
			return
		}
		defer func() {
			_ = db.Close()
			if tun != nil {
				tun.Close()
			}
		}()
		baseRes, baseErr = fetchTableForRowDiff(tCtx, db, schema, table, scanLimit)
	}()
	go func() {
		defer wg.Done()
		db, tun, err := openTempPostgresForDiff(tCtx, otherTarget.Config)
		if err != nil {
			tgtErr = err
			return
		}
		defer func() {
			_ = db.Close()
			if tun != nil {
				tun.Close()
			}
		}()
		tgtRes, tgtErr = fetchTableForRowDiff(tCtx, db, schema, table, scanLimit)
	}()
	wg.Wait()

	if baseErr != nil {
		return nil, fmt.Errorf("baseline (%s): %w", baseTarget.Label, baseErr)
	}
	if tgtErr != nil {
		return nil, fmt.Errorf("target (%s): %w", otherTarget.Label, tgtErr)
	}

	out.PKColumns = baseRes.pkCols
	out.Columns = baseRes.cols
	out.BaseRowCount = baseRes.rowCount
	out.TargetRowCount = tgtRes.rowCount
	if baseRes.rowCount > int64(scanLimit) || tgtRes.rowCount > int64(scanLimit) {
		out.Truncated = true
	}

	if len(baseRes.pkCols) == 0 {
		out.Error = fmt.Sprintf("Table %s.%s has no primary key; row-level diff requires a primary key.", schema, table)
		return out, nil
	}

	tgtColSet := make(map[string]bool, len(tgtRes.cols))
	for _, c := range tgtRes.cols {
		tgtColSet[c] = true
	}
	commonCols := make([]string, 0, len(baseRes.cols))
	for _, c := range baseRes.cols {
		if tgtColSet[c] {
			commonCols = append(commonCols, c)
		}
	}

	qTable := quoteIdentPG(schema) + "." + quoteIdentPG(table)
	var sqlParts []string
	sqlParts = append(sqlParts, fmt.Sprintf("-- Data Sync SQL for %s.%s (%s -> %s)", schema, table, baseTarget.Label, otherTarget.Label))

	toDisplayMap := func(m map[string]sql.NullString, cols []string) map[string]string {
		d := make(map[string]string, len(cols))
		for _, c := range cols {
			d[c] = formatDisplayVal(m[c])
		}
		return d
	}

	buildWherePK := func(m map[string]sql.NullString) string {
		conds := make([]string, len(baseRes.pkCols))
		for i, pk := range baseRes.pkCols {
			conds[i] = fmt.Sprintf("%s = %s", quoteIdentPG(pk), quoteNullLitPG(m[pk]))
		}
		return strings.Join(conds, " AND ")
	}

	// 1. Missing in Target & Modified Rows
	for _, key := range baseRes.order {
		bRow := baseRes.byKey[key]
		tRow, exists := tgtRes.byKey[key]
		if !exists {
			if len(out.MissingInTarget) < limit {
				out.MissingInTarget = append(out.MissingInTarget, toDisplayMap(bRow, baseRes.cols))
				colIdents := make([]string, len(commonCols))
				vals := make([]string, len(commonCols))
				for i, c := range commonCols {
					colIdents[i] = quoteIdentPG(c)
					vals[i] = quoteNullLitPG(bRow[c])
				}
				sqlParts = append(sqlParts, fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s) ON CONFLICT DO NOTHING;", qTable, strings.Join(colIdents, ", "), strings.Join(vals, ", ")))
			}
			continue
		}

		var changed []string
		for _, c := range commonCols {
			bv, tv := bRow[c], tRow[c]
			if bv.Valid != tv.Valid || (bv.Valid && bv.String != tv.String) {
				changed = append(changed, c)
			}
		}
		if len(changed) > 0 && len(out.ModifiedRows) < limit {
			out.ModifiedRows = append(out.ModifiedRows, PgRowDiffModified{
				Key:            key,
				BaseValues:     toDisplayMap(bRow, commonCols),
				TargetValues:   toDisplayMap(tRow, commonCols),
				ChangedColumns: changed,
			})
			sets := make([]string, len(changed))
			for i, c := range changed {
				sets[i] = fmt.Sprintf("%s = %s", quoteIdentPG(c), quoteNullLitPG(bRow[c]))
			}
			sqlParts = append(sqlParts, fmt.Sprintf("UPDATE %s SET %s WHERE %s;", qTable, strings.Join(sets, ", "), buildWherePK(bRow)))
		}
	}

	// 2. Extra in Target
	for _, key := range tgtRes.order {
		if _, exists := baseRes.byKey[key]; !exists {
			if len(out.ExtraInTarget) < limit {
				tRow := tgtRes.byKey[key]
				out.ExtraInTarget = append(out.ExtraInTarget, toDisplayMap(tRow, tgtRes.cols))
				sqlParts = append(sqlParts, fmt.Sprintf("-- Extra row in target: DELETE FROM %s WHERE %s;", qTable, buildWherePK(tRow)))
			}
		}
	}

	if len(sqlParts) == 1 {
		sqlParts = append(sqlParts, "-- No row differences detected within sampled range.")
	}
	out.SyncSQL = strings.Join(sqlParts, "\n")
	return out, nil
}
