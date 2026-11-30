package livedb

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"time"
)

// ReadOnlyQueryResult represents tabular output from the SQL Scratchpad.
type ReadOnlyQueryResult struct {
	Columns    []string   `json:"columns"`
	Rows       [][]string `json:"rows"`
	RowCount   int        `json:"rowCount"`
	Truncated  bool       `json:"truncated"`
	DurationMs int64      `json:"durationMs"`
}

func isAllowedReadOnlyStart(sqlText string) bool {
	trimmed := strings.TrimSpace(sqlText)
	// Strip leading -- line comments
	for strings.HasPrefix(trimmed, "--") {
		if idx := strings.IndexByte(trimmed, '\n'); idx >= 0 {
			trimmed = strings.TrimSpace(trimmed[idx+1:])
		} else {
			return false
		}
	}
	upper := strings.ToUpper(trimmed)
	for _, prefix := range []string{"SELECT", "WITH", "SHOW", "EXPLAIN", "VALUES", "TABLE"} {
		if strings.HasPrefix(upper, prefix) {
			return true
		}
	}
	return false
}

// RunReadOnlyQuery executes a read-only SQL query (capped at 200 rows) for the SQL Scratchpad.
func (c *Client) RunReadOnlyQuery(ctx context.Context, queryText string) (*ReadOnlyQueryResult, error) {
	c.mu.RLock()
	defer c.mu.RUnlock()

	if !c.status.Connected || c.db == nil {
		return nil, fmt.Errorf("not connected to database")
	}
	cleanSQL := strings.TrimSpace(queryText)
	if cleanSQL == "" {
		return nil, fmt.Errorf("SQL query cannot be empty")
	}
	if !isAllowedReadOnlyStart(cleanSQL) {
		return nil, fmt.Errorf("SQL Scratchpad is strictly read-only (SELECT, WITH, SHOW, EXPLAIN, VALUES, TABLE only)")
	}

	qCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	start := time.Now()
	var rows *sql.Rows
	var err error

	if c.isPostgres() {
		tx, txErr := c.db.BeginTx(qCtx, &sql.TxOptions{ReadOnly: true})
		if txErr != nil {
			return nil, fmt.Errorf("begin read-only transaction: %w", txErr)
		}
		defer func() { _ = tx.Rollback() }()
		rows, err = tx.QueryContext(qCtx, cleanSQL)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		return scanScratchpadRows(rows, start)
	}

	// SQL Server read-uncommitted query
	rows, err = c.db.QueryContext(qCtx, "SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;\n"+cleanSQL)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanScratchpadRows(rows, start)
}

func scanScratchpadRows(rows *sql.Rows, start time.Time) (*ReadOnlyQueryResult, error) {
	cols, err := rows.Columns()
	if err != nil {
		return nil, err
	}

	const maxRows = 200
	resultRows := make([][]string, 0)
	truncated := false

	raw := make([]interface{}, len(cols))
	ptrs := make([]interface{}, len(cols))
	for i := range raw {
		ptrs[i] = &raw[i]
	}

	for rows.Next() {
		if len(resultRows) >= maxRows {
			truncated = true
			break
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		rowStrs := make([]string, len(cols))
		for i, v := range raw {
			if v == nil {
				rowStrs[i] = "NULL"
			} else if b, ok := v.([]byte); ok {
				rowStrs[i] = string(b)
			} else {
				rowStrs[i] = fmt.Sprintf("%v", v)
			}
		}
		resultRows = append(resultRows, rowStrs)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	return &ReadOnlyQueryResult{
		Columns:    cols,
		Rows:       resultRows,
		RowCount:   len(resultRows),
		Truncated:  truncated,
		DurationMs: time.Since(start).Milliseconds(),
	}, nil
}
