package livedb

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"sort"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
)

// snapshotPostgresViaSSH collects an entire pgMultiSnapshot directly on the remote VPS
// over SSH using a single psql invocation against the local PostgreSQL socket/loopback.
// This eliminates N SSH-tunnel round-trips and reduces multi-DB compare latency dramatically.
func snapshotPostgresViaSSH(
	ctx context.Context,
	sshClient *ssh.Client,
	remoteHost string,
	remotePort string,
	cfg ConnectionConfig,
	opts PgMultiCompareOptions,
) (*pgMultiSnapshot, error) {
	if sshClient == nil {
		return nil, fmt.Errorf("SSH client unavailable")
	}
	if strings.TrimSpace(remoteHost) == "" {
		remoteHost = "127.0.0.1"
	}
	if strings.TrimSpace(remotePort) == "" {
		remotePort = "5432"
	}
	dbName := strings.TrimSpace(cfg.Database)
	if dbName == "" {
		dbName = "postgres"
	}

	var sqlBuf strings.Builder
	sqlBuf.WriteString("\\pset pager off\n")
	sqlBuf.WriteString("\\pset format unaligned\n")
	sqlBuf.WriteString("\\pset tuples_only on\n")
	sqlBuf.WriteString("\\set ON_ERROR_STOP on\n")

	// 1. Schemas
	if opts.ScopeMode != "tables" {
		sqlBuf.WriteString(`
SELECT 'SCHEMAS:' || COALESCE(jsonb_agg(q)::text, '[]') FROM (
  SELECT n.nspname AS ns
  FROM pg_namespace n
  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND n.nspname NOT LIKE 'pg_toast%'
    AND n.nspname NOT LIKE 'pg_temp%'
  ORDER BY n.nspname
) q;
`)
	}

	// 2. Tables & Columns
	if opts.IncludeTables {
		sqlBuf.WriteString(`
SELECT 'TABLES:' || COALESCE(jsonb_agg(q)::text, '[]') FROM (
  SELECT
    n.nspname AS schema,
    c.relname AS tbl,
    CASE c.relkind WHEN 'p' THEN 'PARTITIONED TABLE' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'BASE TABLE' END AS kind,
    COALESCE(c.reltuples::bigint, 0) AS est_rows,
    COALESCE(obj_description(c.oid, 'pg_class'), '') AS tbl_comment,
    COALESCE(a.attnum, 0) AS att_num,
    COALESCE(a.attname, '') AS col_name,
    COALESCE(format_type(a.atttypid, a.atttypmod), '') AS data_type,
    COALESCE(NOT a.attnotnull, true) AS is_nullable,
    COALESCE(pg_get_expr(ad.adbin, ad.adrelid), '') AS def_val,
    COALESCE(a.attidentity::text, '') AS identity,
    COALESCE(a.attgenerated::text, '') AS generated,
    COALESCE(col_description(c.oid, a.attnum), '') AS col_comment
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
  LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
  WHERE c.relkind IN ('r', 'p', 'f')
    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND n.nspname NOT LIKE 'pg_toast%'
    AND n.nspname NOT LIKE 'pg_temp%'
    AND NOT EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid)
  ORDER BY n.nspname, c.relname, a.attnum
) q;
`)
		if opts.IncludePrivileges {
			sqlBuf.WriteString(`
SELECT 'GRANTS:' || COALESCE(jsonb_agg(q)::text, '[]') FROM (
  SELECT table_schema AS s, table_name AS t, grantee, privilege_type AS priv
  FROM information_schema.role_table_grants
  WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
    AND table_schema NOT LIKE 'pg_toast%'
  ORDER BY table_schema, table_name, grantee, privilege_type
) q;
`)
		}
		if opts.RowCountMode == "exact" && opts.RowCountWorkers <= 1 {
			// Single-statement exact COUNT(*) across all non-system base/partitioned tables using query_to_xml
			sqlBuf.WriteString(`
SELECT 'ROWCOUNTS:' || COALESCE(jsonb_agg(q)::text, '[]') FROM (
  SELECT
    n.nspname || '.' || c.relname AS k,
    (xpath('//row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text::bigint AS cnt
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p')
    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND n.nspname NOT LIKE 'pg_toast%'
    AND n.nspname NOT LIKE 'pg_temp%'
    AND NOT EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid)
  ORDER BY n.nspname, c.relname
) q;
`)
		}
		if opts.IncludeDataChecksum {
			allowAllChecksum := opts.ScopeMode == "tables"
			sqlBuf.WriteString(fmt.Sprintf(`
SELECT 'CHECKSUMS:' || COALESCE(jsonb_agg(q)::text, '[]') FROM (
  SELECT
    n.nspname || '.' || c.relname AS k,
    COALESCE((xpath('//row/h/text()', query_to_xml(format('SELECT COALESCE(md5(string_agg(md5(t::text), '''' ORDER BY md5(t::text))), ''EMPTY'') AS h FROM %%I.%%I t', n.nspname, c.relname), false, true, '')))[1]::text, '') AS h
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p')
    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND n.nspname NOT LIKE 'pg_toast%%'
    AND n.nspname NOT LIKE 'pg_temp%%'
    AND NOT EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid)
    AND (%t OR (
      SELECT count(*) FROM pg_class c2 JOIN pg_namespace n2 ON n2.oid = c2.relnamespace
      WHERE c2.relkind IN ('r', 'p')
        AND n2.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n2.nspname NOT LIKE 'pg_toast%%'
        AND n2.nspname NOT LIKE 'pg_temp%%'
        AND NOT EXISTS (SELECT 1 FROM pg_inherits i2 WHERE i2.inhrelid = c2.oid)
    ) <= 25)
  ORDER BY n.nspname, c.relname
) q;
`, allowAllChecksum))
		}
	}

	// 3. Indexes
	if opts.IncludeIndexes {
		sqlBuf.WriteString(`
SELECT 'INDEXES:' || COALESCE(jsonb_agg(q)::text, '[]') FROM (
  SELECT schemaname AS s, tablename AS t, indexname AS n, indexdef AS d
  FROM pg_indexes
  WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
    AND schemaname NOT LIKE 'pg_toast%'
  ORDER BY schemaname, tablename, indexname
) q;
`)
	}

	// 4. Constraints
	if opts.IncludeConstraints {
		sqlBuf.WriteString(`
SELECT 'CONSTRAINTS:' || COALESCE(jsonb_agg(q)::text, '[]') FROM (
  SELECT n.nspname AS s, cls.relname AS t, c.conname AS n, c.contype::text AS tp, pg_get_constraintdef(c.oid, true) AS d
  FROM pg_constraint c
  JOIN pg_class cls ON cls.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = cls.relnamespace
  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND n.nspname NOT LIKE 'pg_toast%'
    AND c.contype IN ('p', 'u', 'f', 'c', 'x')
  ORDER BY n.nspname, cls.relname, c.conname
) q;
`)
	}

	// 5. Views & MatViews
	if opts.IncludeViews && opts.ScopeMode != "tables" {
		sqlBuf.WriteString(`
SELECT 'VIEWS:' || COALESCE(jsonb_agg(q)::text, '[]') FROM (
  SELECT schemaname AS s, viewname AS n, COALESCE(definition, '') AS d
  FROM pg_views
  WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
    AND schemaname NOT LIKE 'pg_toast%'
  ORDER BY schemaname, viewname
) q;
SELECT 'MATVIEWS:' || COALESCE(jsonb_agg(q)::text, '[]') FROM (
  SELECT schemaname AS s, matviewname AS n, ispopulated AS populated, COALESCE(definition, '') AS d
  FROM pg_matviews
  WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
    AND schemaname NOT LIKE 'pg_toast%'
  ORDER BY schemaname, matviewname
) q;
`)
	}

	// 6. Functions & Procedures
	if opts.IncludeFunctions && opts.ScopeMode != "tables" {
		sqlBuf.WriteString(`
SELECT 'FUNCTIONS:' || COALESCE(jsonb_agg(q)::text, '[]') FROM (
  SELECT
    n.nspname AS s,
    p.proname AS n,
    pg_get_function_identity_arguments(p.oid) AS args,
    CASE p.prokind WHEN 'p' THEN 'PROCEDURE' WHEN 'w' THEN 'WINDOW' ELSE 'FUNCTION' END AS kind,
    l.lanname AS lang,
    CASE WHEN p.prosecdef THEN 'DEFINER' ELSE 'INVOKER' END AS sec_type,
    COALESCE(pg_get_functiondef(p.oid), '') AS def
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_language l ON l.oid = p.prolang
  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND n.nspname NOT LIKE 'pg_toast%'
    AND p.prokind IN ('f', 'p', 'w')
    AND NOT EXISTS (SELECT 1 FROM pg_depend dep WHERE dep.classid = 'pg_proc'::regclass AND dep.objid = p.oid AND dep.deptype = 'e')
  ORDER BY n.nspname, p.proname, args
) q;
`)
	}

	// 7. Triggers
	if opts.IncludeTriggers {
		sqlBuf.WriteString(`
SELECT 'TRIGGERS:' || COALESCE(jsonb_agg(q)::text, '[]') FROM (
  SELECT n.nspname AS s, c.relname AS tbl, t.tgname AS n, t.tgenabled::text AS enabled, pg_get_triggerdef(t.oid, true) AS def
  FROM pg_trigger t
  JOIN pg_class c ON c.oid = t.tgrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE NOT t.tgisinternal
    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND n.nspname NOT LIKE 'pg_toast%'
  ORDER BY n.nspname, c.relname, t.tgname
) q;
`)
	}

	// 8. Sequences
	if opts.IncludeSequences && opts.ScopeMode != "tables" {
		sqlBuf.WriteString(`
SELECT 'SEQUENCES:' || COALESCE(jsonb_agg(q)::text, '[]') FROM (
  SELECT
    schemaname AS s, sequencename AS n, data_type::text AS dt,
    start_value::text AS start_v, min_value::text AS min_v, max_value::text AS max_v,
    increment_by::text AS inc_v, cycle::text AS cyc, cache_size::text AS cache_sz,
    COALESCE(last_value::text, 'NULL') AS last_v
  FROM pg_sequences
  WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
    AND schemaname NOT LIKE 'pg_toast%'
  ORDER BY schemaname, sequencename
) q;
`)
	}

	// 9. Types
	if opts.IncludeTypes && opts.ScopeMode != "tables" {
		sqlBuf.WriteString(`
SELECT 'TYPES:' || COALESCE(jsonb_agg(q)::text, '[]') FROM (
  SELECT
    n.nspname AS s, t.typname AS n,
    CASE t.typtype WHEN 'e' THEN 'ENUM' WHEN 'c' THEN 'COMPOSITE' WHEN 'd' THEN 'DOMAIN' WHEN 'r' THEN 'RANGE' ELSE t.typtype::text END AS kind,
    COALESCE((SELECT string_agg(quote_literal(e.enumlabel), ', ' ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid), '') AS enum_vals
  FROM pg_type t
  JOIN pg_namespace n ON n.oid = t.typnamespace
  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND n.nspname NOT LIKE 'pg_toast%'
    AND t.typtype IN ('e', 'd', 'r')
    AND NOT EXISTS (SELECT 1 FROM pg_depend dep WHERE dep.classid = 'pg_type'::regclass AND dep.objid = t.oid AND dep.deptype = 'e')
  ORDER BY n.nspname, t.typname
) q;
`)
	}

	// 10. Extensions
	if opts.IncludeExtensions && opts.ScopeMode == "full" {
		sqlBuf.WriteString(`
SELECT 'EXTENSIONS:' || COALESCE(jsonb_agg(q)::text, '[]') FROM (
  SELECT e.extname AS n, n.nspname AS s, e.extversion AS ver
  FROM pg_extension e
  JOIN pg_namespace n ON n.oid = e.extnamespace
  ORDER BY e.extname
) q;
`)
	}

	// 11. RLS
	if opts.IncludeRLS {
		sqlBuf.WriteString(`
SELECT 'RLS:' || COALESCE(jsonb_agg(q)::text, '[]') FROM (
  SELECT
    n.nspname AS s, c.relname AS tbl, p.polname AS pol,
    CASE p.polcmd WHEN 'r' THEN 'SELECT' WHEN 'a' THEN 'INSERT' WHEN 'w' THEN 'UPDATE' WHEN 'd' THEN 'DELETE' ELSE 'ALL' END AS cmd,
    p.polpermissive AS permissive,
    COALESCE(ARRAY_TO_STRING(ARRAY(SELECT CASE WHEN r = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(r) END FROM unnest(p.polroles) r), ', '), 'PUBLIC') AS roles,
    COALESCE(pg_get_expr(p.polqual, p.polrelid), '') AS using_expr,
    COALESCE(pg_get_expr(p.polwithcheck, p.polrelid), '') AS check_expr
  FROM pg_policy p
  JOIN pg_class c ON c.oid = p.polrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
  ORDER BY n.nspname, c.relname, p.polname
) q;
`)
	}

	sess, err := sshClient.NewSession()
	if err != nil {
		return nil, fmt.Errorf("open SSH session: %w", err)
	}
	defer sess.Close()

	var stdoutBuf, stderrBuf bytes.Buffer
	sess.Stdin = strings.NewReader(sqlBuf.String())
	sess.Stdout = &stdoutBuf
	sess.Stderr = &stderrBuf

	cmd := fmt.Sprintf(
		"PGPASSWORD=%s psql -X -A -t -h %s -p %s -U %s -d %s -q -f -",
		shellQuoteSSH(cfg.Password),
		shellQuoteSSH(remoteHost),
		shellQuoteSSH(remotePort),
		shellQuoteSSH(cfg.Username),
		shellQuoteSSH(dbName),
	)

	tCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()

	done := make(chan error, 1)
	go func() {
		done <- sess.Run(cmd)
	}()

	select {
	case <-tCtx.Done():
		_ = sess.Close()
		return nil, fmt.Errorf("VPS psql compare timed out: %w", tCtx.Err())
	case runErr := <-done:
		if runErr != nil {
			msg := strings.TrimSpace(stderrBuf.String())
			if msg == "" {
				msg = strings.TrimSpace(stdoutBuf.String())
			}
			return nil, fmt.Errorf("VPS psql failed: %s (%w)", msg, runErr)
		}
	}

	snap := parseSSHCompareOutput(stdoutBuf.String(), opts)

	// Optional parallel multi-worker exact COUNT(*) directly on the VPS via W parallel psql workers
	if opts.IncludeTables && opts.RowCountMode == "exact" && opts.RowCountWorkers > 1 && len(snap.Tables) > 0 {
		workers := opts.RowCountWorkers
		if workers > 8 {
			workers = 8
		}
		keys := make([]string, 0, len(snap.Tables))
		for k, meta := range snap.Tables {
			if meta.Kind == "FOREIGN TABLE" {
				continue
			}
			keys = append(keys, k)
		}
		sort.Strings(keys)
		if workers > len(keys) {
			workers = len(keys)
		}

		// Split keys evenly into `workers` buckets
		buckets := make([][]string, workers)
		for idx, k := range keys {
			b := idx % workers
			buckets[b] = append(buckets[b], k)
		}

		var sh strings.Builder
		sh.WriteString("d=$(mktemp -d); trap 'rm -rf \"$d\"' EXIT\n")
		baseEnvPsql := fmt.Sprintf(
			"PGPASSWORD=%s psql -X -A -t -h %s -p %s -U %s -d %s -q",
			shellQuoteSSH(cfg.Password),
			shellQuoteSSH(remoteHost),
			shellQuoteSSH(remotePort),
			shellQuoteSSH(cfg.Username),
			shellQuoteSSH(dbName),
		)

		for wi, bucket := range buckets {
			if len(bucket) == 0 {
				continue
			}
			parts := make([]string, len(bucket))
			for pi, k := range bucket {
				meta := snap.Tables[k]
				qTbl := qualifyTablePG(meta.Schema, meta.Name)
				parts[pi] = fmt.Sprintf("SELECT %s AS k, COUNT(*)::bigint AS cnt FROM %s", quoteLitPG(k), qTbl)
			}
			workerSQL := fmt.Sprintf("SELECT 'ROWCOUNTS:' || COALESCE(jsonb_agg(q)::text, '[]') FROM (%s) q;", strings.Join(parts, " UNION ALL "))
			sh.WriteString(fmt.Sprintf("%s -c %s > \"$d/w_%d\" &\n", baseEnvPsql, shellQuoteSSH(workerSQL), wi))
		}
		sh.WriteString("wait\ncat \"$d\"/w_* 2>/dev/null || true\n")

		pSess, pErr := sshClient.NewSession()
		if pErr == nil {
			defer pSess.Close()
			var pOut bytes.Buffer
			pSess.Stdout = &pOut
			pCtx, pCancel := context.WithTimeout(ctx, 45*time.Second)
			pDone := make(chan error, 1)
			go func() {
				pDone <- pSess.Run("sh -c " + shellQuoteSSH(sh.String()))
			}()
			select {
			case <-pCtx.Done():
				_ = pSess.Close()
			case runErr := <-pDone:
				if runErr == nil {
					applySSHRowCountsOutput(snap, pOut.String())
				}
			}
			pCancel()
		}
	}

	return snap, nil
}

var knownSSHCompareTags = map[string]bool{
	"SCHEMAS": true, "TABLES": true, "GRANTS": true, "ROWCOUNTS": true, "CHECKSUMS": true,
	"INDEXES": true, "CONSTRAINTS": true, "VIEWS": true, "MATVIEWS": true,
	"FUNCTIONS": true, "TRIGGERS": true, "SEQUENCES": true, "TYPES": true,
	"EXTENSIONS": true, "RLS": true,
}

func splitSSHCompareSections(raw string) [][2]string {
	var sections [][2]string
	curTag := ""
	var curBuf strings.Builder
	flush := func() {
		if curTag != "" {
			sections = append(sections, [2]string{curTag, strings.TrimSpace(curBuf.String())})
			curTag = ""
			curBuf.Reset()
		}
	}
	for _, line := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		if colon := strings.IndexByte(line, ':'); colon > 0 {
			prefix := strings.TrimSpace(line[:colon])
			if knownSSHCompareTags[prefix] {
				flush()
				curTag = prefix
				curBuf.WriteString(line[colon+1:])
				continue
			}
		}
		if curTag != "" {
			curBuf.WriteByte('\n')
			curBuf.WriteString(line)
		}
	}
	flush()
	return sections
}

func applySSHRowCountsOutput(snap *pgMultiSnapshot, raw string) {
	for _, sec := range splitSSHCompareSections(raw) {
		if sec[0] != "ROWCOUNTS" {
			continue
		}
		var items []struct {
			K   string `json:"k"`
			Cnt int64  `json:"cnt"`
		}
		if json.Unmarshal([]byte(sec[1]), &items) == nil {
			for _, it := range items {
				if meta, ok := snap.Tables[it.K]; ok {
					v := it.Cnt
					meta.RowCount = &v
					snap.Tables[it.K] = meta
				}
			}
		}
	}
}

func parseSSHCompareOutput(raw string, opts PgMultiCompareOptions) *pgMultiSnapshot {
	snap := newPgMultiSnapshot()
	schemaFilter, tableFilter := makeScopeMatchers(opts)
	tableOrder := make([]string, 0, 64)
	rowCountsMap := map[string]int64{}
	checksumMap := map[string]string{}
	grantsByTable := map[string]map[string][]string{}

	for _, sec := range splitSSHCompareSections(raw) {
		tag, payload := sec[0], sec[1]

		switch tag {
		case "SCHEMAS":
			var items []struct {
				Ns string `json:"ns"`
			}
			if json.Unmarshal([]byte(payload), &items) == nil {
				for _, it := range items {
					if !scopeAllowsSchema(it.Ns, schemaFilter) {
						continue
					}
					snap.Schemas[it.Ns] = pgCompareGenericObj{
						Key:        "schema:" + it.Ns,
						Category:   "schema",
						Schema:     it.Ns,
						Name:       it.Ns,
						Definition: fmt.Sprintf("CREATE SCHEMA IF NOT EXISTS %s;", quoteIdentPG(it.Ns)),
						Attrs:      map[string]string{"Schema": it.Ns},
					}
				}
			}
		case "TABLES":
			var items []struct {
				Schema     string `json:"schema"`
				Tbl        string `json:"tbl"`
				Kind       string `json:"kind"`
				EstRows    int64  `json:"est_rows"`
				TblComment string `json:"tbl_comment"`
				AttNum     int64  `json:"att_num"`
				ColName    string `json:"col_name"`
				DataType   string `json:"data_type"`
				IsNullable bool   `json:"is_nullable"`
				DefVal     string `json:"def_val"`
				Identity   string `json:"identity"`
				Generated  string `json:"generated"`
				ColComment string `json:"col_comment"`
			}
			if json.Unmarshal([]byte(payload), &items) == nil {
				for _, it := range items {
					if !scopeAllowsTable(it.Schema, it.Tbl, schemaFilter, tableFilter) {
						continue
					}
					key := it.Schema + "." + it.Tbl
					meta, exists := snap.Tables[key]
					if !exists {
						var rcPtr *int64
						if opts.RowCountMode == "estimate" {
							v := it.EstRows
							if v < 0 {
								v = 0
							}
							rcPtr = &v
						}
						meta = pgCompareTableMeta{
							Schema:   it.Schema,
							Name:     it.Tbl,
							Kind:     it.Kind,
							Columns:  []pgCompareColumnMeta{},
							RowCount: rcPtr,
							Comment:  strings.TrimSpace(it.TblComment),
						}
						tableOrder = append(tableOrder, key)
					}
					if it.ColName != "" && it.AttNum > 0 {
						meta.Columns = append(meta.Columns, pgCompareColumnMeta{
							Ordinal:    int(it.AttNum),
							Name:       it.ColName,
							DataType:   it.DataType,
							IsNullable: it.IsNullable,
							DefaultVal: it.DefVal,
							Identity:   strings.TrimSpace(it.Identity),
							Generated:  strings.TrimSpace(it.Generated),
							Comment:    strings.TrimSpace(it.ColComment),
						})
					}
					snap.Tables[key] = meta
				}
			}
		case "GRANTS":
			var items []struct {
				S       string `json:"s"`
				T       string `json:"t"`
				Grantee string `json:"grantee"`
				Priv    string `json:"priv"`
			}
			if json.Unmarshal([]byte(payload), &items) == nil {
				for _, it := range items {
					if !scopeAllowsTable(it.S, it.T, schemaFilter, tableFilter) {
						continue
					}
					k := it.S + "." + it.T
					if grantsByTable[k] == nil {
						grantsByTable[k] = map[string][]string{}
					}
					grantsByTable[k][it.Grantee] = append(grantsByTable[k][it.Grantee], it.Priv)
				}
			}
		case "ROWCOUNTS":
			var items []struct {
				K   string `json:"k"`
				Cnt int64  `json:"cnt"`
			}
			if json.Unmarshal([]byte(payload), &items) == nil {
				for _, it := range items {
					rowCountsMap[it.K] = it.Cnt
				}
			}
		case "CHECKSUMS":
			var items []struct {
				K string `json:"k"`
				H string `json:"h"`
			}
			if json.Unmarshal([]byte(payload), &items) == nil {
				for _, it := range items {
					checksumMap[it.K] = it.H
				}
			}
		case "INDEXES":
			var items []struct {
				S string `json:"s"`
				T string `json:"t"`
				N string `json:"n"`
				D string `json:"d"`
			}
			if json.Unmarshal([]byte(payload), &items) == nil {
				for _, it := range items {
					if !scopeAllowsTable(it.S, it.T, schemaFilter, tableFilter) {
						continue
					}
					key := it.S + "." + it.T + "." + it.N
					snap.Indexes[key] = pgCompareGenericObj{
						Key:         "index:" + key,
						Category:    "index",
						Schema:      it.S,
						Name:        it.N,
						ParentTable: it.S + "." + it.T,
						Definition:  it.D,
						Attrs:       map[string]string{"Table": it.S + "." + it.T, "Definition": it.D},
					}
				}
			}
		case "CONSTRAINTS":
			var items []struct {
				S  string `json:"s"`
				T  string `json:"t"`
				N  string `json:"n"`
				Tp string `json:"tp"`
				D  string `json:"d"`
			}
			if json.Unmarshal([]byte(payload), &items) == nil {
				for _, it := range items {
					if !scopeAllowsTable(it.S, it.T, schemaFilter, tableFilter) {
						continue
					}
					kindLabel := map[string]string{
						"p": "PRIMARY KEY", "u": "UNIQUE", "f": "FOREIGN KEY", "c": "CHECK", "x": "EXCLUDE",
					}[it.Tp]
					if kindLabel == "" {
						kindLabel = it.Tp
					}
					key := it.S + "." + it.T + "." + it.N
					snap.Constraint[key] = pgCompareGenericObj{
						Key:         "constraint:" + key,
						Category:    "constraint",
						Schema:      it.S,
						Name:        it.N,
						ParentTable: it.S + "." + it.T,
						Definition:  fmt.Sprintf("ALTER TABLE %s ADD CONSTRAINT %s %s;", qualifyTablePG(it.S, it.T), quoteIdentPG(it.N), it.D),
						Attrs:       map[string]string{"Table": it.S + "." + it.T, "Type": kindLabel, "Definition": it.D},
					}
				}
			}
		case "VIEWS":
			var items []struct {
				S string `json:"s"`
				N string `json:"n"`
				D string `json:"d"`
			}
			if json.Unmarshal([]byte(payload), &items) == nil {
				for _, it := range items {
					if !scopeAllowsSchema(it.S, schemaFilter) {
						continue
					}
					key := it.S + "." + it.N
					fullDef := fmt.Sprintf("CREATE OR REPLACE VIEW %s AS\n%s", qualifyTablePG(it.S, it.N), strings.TrimSpace(it.D))
					if !strings.HasSuffix(fullDef, ";") {
						fullDef += ";"
					}
					snap.Views[key] = pgCompareGenericObj{
						Key: "view:" + key, Category: "view", Schema: it.S, Name: it.N, Definition: fullDef,
						Attrs: map[string]string{"Schema": it.S, "Definition": strings.TrimSpace(it.D)},
					}
				}
			}
		case "MATVIEWS":
			var items []struct {
				S         string `json:"s"`
				N         string `json:"n"`
				Populated bool   `json:"populated"`
				D         string `json:"d"`
			}
			if json.Unmarshal([]byte(payload), &items) == nil {
				for _, it := range items {
					if !scopeAllowsSchema(it.S, schemaFilter) {
						continue
					}
					key := it.S + "." + it.N
					defClean := strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(it.D), ";"))
					fullDef := fmt.Sprintf("CREATE MATERIALIZED VIEW IF NOT EXISTS %s AS\n%s;", qualifyTablePG(it.S, it.N), defClean)
					snap.MatViews[key] = pgCompareGenericObj{
						Key: "matview:" + key, Category: "matview", Schema: it.S, Name: it.N, Definition: fullDef,
						Attrs: map[string]string{"Schema": it.S, "Populated": fmt.Sprintf("%t", it.Populated), "Definition": defClean},
					}
				}
			}
		case "FUNCTIONS":
			var items []struct {
				S       string `json:"s"`
				N       string `json:"n"`
				Args    string `json:"args"`
				Kind    string `json:"kind"`
				Lang    string `json:"lang"`
				SecType string `json:"sec_type"`
				Def     string `json:"def"`
			}
			if json.Unmarshal([]byte(payload), &items) == nil {
				for _, it := range items {
					if !scopeAllowsSchema(it.S, schemaFilter) {
						continue
					}
					sig := fmt.Sprintf("%s(%s)", it.N, it.Args)
					key := it.S + "." + sig
					snap.Functions[key] = pgCompareGenericObj{
						Key: "function:" + key, Category: "function", Schema: it.S, Name: sig, Definition: strings.TrimSpace(it.Def),
						Attrs: map[string]string{"Kind": it.Kind, "Language": it.Lang, "Security": it.SecType},
					}
				}
			}
		case "TRIGGERS":
			var items []struct {
				S       string `json:"s"`
				Tbl     string `json:"tbl"`
				N       string `json:"n"`
				Enabled string `json:"enabled"`
				Def     string `json:"def"`
			}
			if json.Unmarshal([]byte(payload), &items) == nil {
				for _, it := range items {
					if !scopeAllowsTable(it.S, it.Tbl, schemaFilter, tableFilter) {
						continue
					}
					key := it.S + "." + it.Tbl + "." + it.N
					snap.Triggers[key] = pgCompareGenericObj{
						Key: "trigger:" + key, Category: "trigger", Schema: it.S, Name: it.N, ParentTable: it.S + "." + it.Tbl,
						Definition: strings.TrimSpace(it.Def) + ";",
						Attrs:      map[string]string{"Table": it.S + "." + it.Tbl, "Enabled": it.Enabled},
					}
				}
			}
		case "SEQUENCES":
			var items []struct {
				S       string `json:"s"`
				N       string `json:"n"`
				Dt      string `json:"dt"`
				StartV  string `json:"start_v"`
				MinV    string `json:"min_v"`
				MaxV    string `json:"max_v"`
				IncV    string `json:"inc_v"`
				Cyc     string `json:"cyc"`
				CacheSz string `json:"cache_sz"`
				LastV   string `json:"last_v"`
			}
			if json.Unmarshal([]byte(payload), &items) == nil {
				for _, it := range items {
					if !scopeAllowsSchema(it.S, schemaFilter) {
						continue
					}
					key := it.S + "." + it.N
					cycleClause := "NO CYCLE"
					if it.Cyc == "true" || it.Cyc == "t" {
						cycleClause = "CYCLE"
					}
					def := fmt.Sprintf(
						"CREATE SEQUENCE IF NOT EXISTS %s AS %s INCREMENT BY %s MINVALUE %s MAXVALUE %s START %s CACHE %s %s;",
						qualifyTablePG(it.S, it.N), it.Dt, it.IncV, it.MinV, it.MaxV, it.StartV, it.CacheSz, cycleClause,
					)
					attrs := map[string]string{
						"Type": it.Dt, "Increment": it.IncV, "Start": it.StartV,
						"Min/Max": it.MinV + " .. " + it.MaxV, "Cycle": it.Cyc, "Cache": it.CacheSz,
					}
					if !opts.IgnoreSequenceValue {
						attrs["LastValue"] = it.LastV
					}
					snap.Sequences[key] = pgCompareGenericObj{
						Key: "sequence:" + key, Category: "sequence", Schema: it.S, Name: it.N, Definition: def, Attrs: attrs,
					}
				}
			}
		case "TYPES":
			var items []struct {
				S        string `json:"s"`
				N        string `json:"n"`
				Kind     string `json:"kind"`
				EnumVals string `json:"enum_vals"`
			}
			if json.Unmarshal([]byte(payload), &items) == nil {
				for _, it := range items {
					if !scopeAllowsSchema(it.S, schemaFilter) {
						continue
					}
					key := it.S + "." + it.N
					def := fmt.Sprintf("-- %s type %s", it.Kind, qualifyTablePG(it.S, it.N))
					if it.Kind == "ENUM" && it.EnumVals != "" {
						def = fmt.Sprintf("CREATE TYPE %s AS ENUM (%s);", qualifyTablePG(it.S, it.N), it.EnumVals)
					}
					snap.Types[key] = pgCompareGenericObj{
						Key: "type:" + key, Category: "type", Schema: it.S, Name: it.N, Definition: def,
						Attrs: map[string]string{"Kind": it.Kind, "Values": it.EnumVals},
					}
				}
			}
		case "EXTENSIONS":
			var items []struct {
				N   string `json:"n"`
				S   string `json:"s"`
				Ver string `json:"ver"`
			}
			if json.Unmarshal([]byte(payload), &items) == nil {
				for _, it := range items {
					snap.Extensions[it.N] = pgCompareGenericObj{
						Key: "extension:" + it.N, Category: "extension", Schema: it.S, Name: it.N,
						Definition: fmt.Sprintf("CREATE EXTENSION IF NOT EXISTS %s WITH SCHEMA %s;", quoteIdentPG(it.N), quoteIdentPG(it.S)),
						Attrs:      map[string]string{"Schema": it.S, "Version": it.Ver},
					}
				}
			}
		case "RLS":
			var items []struct {
				S          string `json:"s"`
				Tbl        string `json:"tbl"`
				Pol        string `json:"pol"`
				Cmd        string `json:"cmd"`
				Permissive bool   `json:"permissive"`
				Roles      string `json:"roles"`
				UsingExpr  string `json:"using_expr"`
				CheckExpr  string `json:"check_expr"`
			}
			if json.Unmarshal([]byte(payload), &items) == nil {
				for _, it := range items {
					if !scopeAllowsTable(it.S, it.Tbl, schemaFilter, tableFilter) {
						continue
					}
					key := it.S + "." + it.Tbl + "." + it.Pol
					permWord := "PERMISSIVE"
					if !it.Permissive {
						permWord = "RESTRICTIVE"
					}
					var sb strings.Builder
					sb.WriteString(fmt.Sprintf("CREATE POLICY %s ON %s AS %s FOR %s TO %s",
						quoteIdentPG(it.Pol), qualifyTablePG(it.S, it.Tbl), permWord, it.Cmd, it.Roles))
					if it.UsingExpr != "" {
						sb.WriteString(fmt.Sprintf(" USING (%s)", it.UsingExpr))
					}
					if it.CheckExpr != "" {
						sb.WriteString(fmt.Sprintf(" WITH CHECK (%s)", it.CheckExpr))
					}
					sb.WriteString(";")
					snap.RLS[key] = pgCompareGenericObj{
						Key: "rls:" + key, Category: "rls", Schema: it.S, Name: it.Pol, ParentTable: it.S + "." + it.Tbl,
						Definition: sb.String(),
						Attrs: map[string]string{
							"Table": it.S + "." + it.Tbl, "Command": it.Cmd, "Permissive": permWord,
							"Roles": it.Roles, "USING": it.UsingExpr, "WITH CHECK": it.CheckExpr,
						},
					}
				}
			}
		}
	}

	// Merge grants, exact counts, checksums, and built table definitions
	for _, key := range tableOrder {
		meta := snap.Tables[key]
		if byGrantee, ok := grantsByTable[key]; ok {
			grantees := make([]string, 0, len(byGrantee))
			for g := range byGrantee {
				grantees = append(grantees, g)
			}
			sort.Strings(grantees)
			grantList := make([]string, 0, len(grantees))
			for _, g := range grantees {
				privs := byGrantee[g]
				sort.Strings(privs)
				grantList = append(grantList, g+":"+strings.Join(privs, ","))
			}
			meta.Grants = grantList
		}
		if opts.RowCountMode == "exact" {
			if cnt, ok := rowCountsMap[key]; ok {
				v := cnt
				meta.RowCount = &v
			}
		}
		if opts.IncludeDataChecksum {
			if h, ok := checksumMap[key]; ok && h != "" {
				meta.DataHash = h
			}
		}
		meta.Definition = buildMultiTableCreateSQL(meta)
		snap.Tables[key] = meta
	}

	return snap
}

func (c *Client) getActiveSSHTunnelForCompare(t PgCompareResolvedTarget) (*ssh.Client, string, string, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.activeTunnel == nil || c.activeTunnel.client == nil || !c.status.Connected {
		return nil, "", "", false
	}
	matchesHost := t.ProfileID == "__active__" ||
		(t.Config.SSHTunnel.Enabled &&
			strings.EqualFold(strings.TrimSpace(t.Config.SSHTunnel.Host), strings.TrimSpace(c.config.SSHTunnel.Host)))
	if !matchesHost {
		return nil, "", "", false
	}
	h, p, err := net.SplitHostPort(c.activeTunnel.TargetAddr)
	if err != nil || h == "" {
		return c.activeTunnel.client, "127.0.0.1", "5432", true
	}
	return c.activeTunnel.client, h, p, true
}
