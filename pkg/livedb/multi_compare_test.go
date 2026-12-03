package livedb

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func int64Ptr(v int64) *int64 {
	return &v
}

func makeSampleTargets() []PgCompareTargetInput {
	return []PgCompareTargetInput{
		{ID: "prod", Label: "PROD (app_db)", ProfileID: "p1", Environment: "PROD", Database: "app_db", IsBaseline: true},
		{ID: "stg", Label: "STG (app_db)", ProfileID: "p2", Environment: "STG", Database: "app_db", IsBaseline: false},
		{ID: "qa", Label: "QA (app_db)", ProfileID: "p3", Environment: "QA", Database: "app_db", IsBaseline: false},
	}
}

func TestBuildMultiCompareReport_ThreeWayDiff(t *testing.T) {
	targets := makeSampleTargets()

	prodSnap := newPgMultiSnapshot()
	prodSnap.Schemas["public"] = pgCompareGenericObj{Key: "schema:public", Category: "schema", Schema: "public", Name: "public", Definition: `CREATE SCHEMA IF NOT EXISTS "public";`}
	prodSnap.Tables["public.users"] = pgCompareTableMeta{
		Schema: "public", Name: "users", Kind: "BASE TABLE",
		Columns: []pgCompareColumnMeta{
			{Ordinal: 1, Name: "id", DataType: "bigint", IsNullable: false, Identity: "a"},
			{Ordinal: 2, Name: "email", DataType: "character varying(120)", IsNullable: false},
			{Ordinal: 3, Name: "status", DataType: "text", IsNullable: false, DefaultVal: "'active'::text"},
		},
		RowCount:   int64Ptr(1500),
		DataHash:   "abc123",
		Definition: `CREATE TABLE IF NOT EXISTS "public"."users" ("id" bigint NOT NULL);`,
	}
	prodSnap.Tables["public.audit_log"] = pgCompareTableMeta{
		Schema: "public", Name: "audit_log", Kind: "BASE TABLE",
		Columns:    []pgCompareColumnMeta{{Ordinal: 1, Name: "id", DataType: "bigint", IsNullable: false}},
		RowCount:   int64Ptr(400),
		DataHash:   "zzz999",
		Definition: `CREATE TABLE IF NOT EXISTS "public"."audit_log" ("id" bigint NOT NULL);`,
	}
	prodSnap.Views["public.active_users"] = pgCompareGenericObj{
		Key: "view:public.active_users", Category: "view", Schema: "public", Name: "active_users",
		Definition: "CREATE OR REPLACE VIEW \"public\".\"active_users\" AS SELECT id, email FROM public.users;",
		Attrs:      map[string]string{"Schema": "public", "Definition": "SELECT id, email FROM public.users;"},
	}
	prodSnap.Sequences["public.users_id_seq"] = pgCompareGenericObj{
		Key: "sequence:public.users_id_seq", Category: "sequence", Schema: "public", Name: "users_id_seq",
		Definition: `CREATE SEQUENCE IF NOT EXISTS "public"."users_id_seq";`,
		Attrs:      map[string]string{"LastValue": "1500"},
	}

	// STG: users email varchar(80) (type mismatch), status missing column, extra index idx_stg_temp
	stgSnap := newPgMultiSnapshot()
	stgSnap.Schemas["public"] = prodSnap.Schemas["public"]
	stgSnap.Tables["public.users"] = pgCompareTableMeta{
		Schema: "public", Name: "users", Kind: "BASE TABLE",
		Columns: []pgCompareColumnMeta{
			{Ordinal: 1, Name: "id", DataType: "bigint", IsNullable: false, Identity: "a"},
			{Ordinal: 2, Name: "email", DataType: "character varying(80)", IsNullable: false},
		},
		RowCount:   int64Ptr(1500),
		DataHash:   "abc123",
		Definition: `CREATE TABLE IF NOT EXISTS "public"."users" ("id" bigint NOT NULL);`,
	}
	stgSnap.Tables["public.audit_log"] = prodSnap.Tables["public.audit_log"]
	stgSnap.Indexes["public.users.idx_stg_temp"] = pgCompareGenericObj{
		Key: "index:public.users.idx_stg_temp", Category: "index", Schema: "public", Name: "idx_stg_temp",
		ParentTable: "public.users",
		Definition:  "CREATE INDEX idx_stg_temp ON public.users USING btree (email)",
	}
	// Extra whitespace in view definition should match when IgnoreWhitespace is true
	stgSnap.Views["public.active_users"] = pgCompareGenericObj{
		Key: "view:public.active_users", Category: "view", Schema: "public", Name: "active_users",
		Definition: "CREATE   OR REPLACE VIEW\n  \"public\".\"active_users\"  AS   SELECT id, email   FROM public.users;",
		Attrs:      map[string]string{"Schema": "public", "Definition": "SELECT id, email FROM public.users;"},
	}
	stgSnap.Sequences["public.users_id_seq"] = pgCompareGenericObj{
		Key: "sequence:public.users_id_seq", Category: "sequence", Schema: "public", Name: "users_id_seq",
		Definition: `CREATE SEQUENCE IF NOT EXISTS "public"."users_id_seq";`,
		Attrs:      map[string]string{"LastValue": "42"},
	}

	// QA: users matches schema but row count + checksum differ; audit_log is missing completely
	qaSnap := newPgMultiSnapshot()
	qaSnap.Schemas["public"] = prodSnap.Schemas["public"]
	qaSnap.Tables["public.users"] = pgCompareTableMeta{
		Schema:     "public",
		Name:       "users",
		Kind:       "BASE TABLE",
		Columns:    prodSnap.Tables["public.users"].Columns,
		RowCount:   int64Ptr(1490),
		DataHash:   "qa_diff_hash",
		Definition: prodSnap.Tables["public.users"].Definition,
	}
	qaSnap.Views["public.active_users"] = prodSnap.Views["public.active_users"]
	qaSnap.Sequences["public.users_id_seq"] = prodSnap.Sequences["public.users_id_seq"]

	opts := PgMultiCompareOptions{
		ScopeMode:           "full",
		IncludeTables:       true,
		IncludeIndexes:      true,
		IncludeViews:        true,
		IncludeSequences:    true,
		RowCountMode:        "exact",
		IncludeDataChecksum: true,
		IgnoreWhitespace:    true,
		IgnoreSequenceValue: true,
	}

	report := buildMultiCompareReport(
		"prod",
		targets,
		map[string]*pgMultiSnapshot{"prod": prodSnap, "stg": stgSnap, "qa": qaSnap},
		map[string]error{},
		map[string]int64{"prod": 12, "stg": 18, "qa": 15},
		opts,
	)

	if report.TotalObjects != 6 {
		t.Fatalf("TotalObjects = %d, want 6", report.TotalObjects)
	}
	// public, active_users, users_id_seq match => 3 matched
	if report.MatchedObjects != 3 {
		t.Fatalf("MatchedObjects = %d, want 3", report.MatchedObjects)
	}
	byKey := map[string]PgCompareObjectRow{}
	for _, r := range report.Rows {
		byKey[r.Key] = r
	}
	if byKey["table:public.users"].OverallStatus != "mismatch" {
		t.Fatalf("users table expected mismatch, got %q", byKey["table:public.users"].OverallStatus)
	}
	if byKey["table:public.audit_log"].OverallStatus != "missing" {
		t.Fatalf("audit_log table expected missing, got %q", byKey["table:public.audit_log"].OverallStatus)
	}
	if byKey["index:public.users.idx_stg_temp"].OverallStatus != "extra" {
		t.Fatalf("idx_stg_temp expected extra, got %q", byKey["index:public.users.idx_stg_temp"].OverallStatus)
	}
	if byKey["index:public.users.idx_stg_temp"].Cells["qa"].Status != "absent" ||
		byKey["index:public.users.idx_stg_temp"].Cells["qa"].Summary != "— Not in DB" {
		t.Fatalf("qa idx_stg_temp cell expected absent ('— Not in DB'), got %+v", byKey["index:public.users.idx_stg_temp"].Cells["qa"])
	}
	if byKey["index:public.users.idx_stg_temp"].Cells["prod"].Status != "absent" {
		t.Fatalf("prod baseline idx_stg_temp cell expected absent, got %+v", byKey["index:public.users.idx_stg_temp"].Cells["prod"])
	}
	if byKey["table:public.users"].Cells["qa"].Status != "mismatch" {
		t.Fatalf("qa users cell expected mismatch due to row count & checksum, got %+v", byKey["table:public.users"].Cells["qa"])
	}
	if !strings.Contains(byKey["table:public.users"].Cells["stg"].SyncSQL, "ADD COLUMN IF NOT EXISTS \"status\"") {
		t.Fatalf("expected missing status column ADD COLUMN SQL in stg cell: %q", byKey["table:public.users"].Cells["stg"].SyncSQL)
	}
}

func TestBuildMultiCompareReport_DetailedAssertionsAndNoiseFlags(t *testing.T) {
	targets := makeSampleTargets()

	prodSnap := newPgMultiSnapshot()
	prodSnap.Schemas["public"] = pgCompareGenericObj{Key: "schema:public", Category: "schema", Schema: "public", Name: "public", Definition: `CREATE SCHEMA IF NOT EXISTS "public";`}
	prodSnap.Tables["public.orders"] = pgCompareTableMeta{
		Schema: "public", Name: "orders", Kind: "BASE TABLE",
		Columns: []pgCompareColumnMeta{
			{Ordinal: 1, Name: "id", DataType: "bigint", IsNullable: false},
			{Ordinal: 2, Name: "total", DataType: "numeric(12,2)", IsNullable: false},
		},
		RowCount:   int64Ptr(500),
		DataHash:   "hash_prod",
		Definition: `CREATE TABLE IF NOT EXISTS "public"."orders" ("id" bigint NOT NULL, "total" numeric(12,2) NOT NULL);`,
	}
	prodSnap.Views["public.v_orders"] = pgCompareGenericObj{
		Key: "view:public.v_orders", Category: "view", Schema: "public", Name: "v_orders",
		Definition: "CREATE OR REPLACE VIEW \"public\".\"v_orders\" AS SELECT id FROM public.orders;",
	}
	prodSnap.Sequences["public.orders_id_seq"] = pgCompareGenericObj{
		Key: "sequence:public.orders_id_seq", Category: "sequence", Schema: "public", Name: "orders_id_seq",
		Definition: `CREATE SEQUENCE IF NOT EXISTS "public"."orders_id_seq";`,
		Attrs:      map[string]string{"LastValue": "500"},
	}

	stgSnap := newPgMultiSnapshot()
	stgSnap.Schemas["public"] = prodSnap.Schemas["public"]
	stgSnap.Tables["public.orders"] = pgCompareTableMeta{
		Schema: "public", Name: "orders", Kind: "BASE TABLE",
		Columns: []pgCompareColumnMeta{
			{Ordinal: 1, Name: "id", DataType: "bigint", IsNullable: false},
			{Ordinal: 2, Name: "total", DataType: "numeric(10,2)", IsNullable: true},
		},
		RowCount:   int64Ptr(500),
		DataHash:   "hash_prod",
		Definition: `CREATE TABLE IF NOT EXISTS "public"."orders" ("id" bigint NOT NULL, "total" numeric(10,2));`,
	}
	stgSnap.Views["public.v_orders"] = pgCompareGenericObj{
		Key: "view:public.v_orders", Category: "view", Schema: "public", Name: "v_orders",
		Definition: "CREATE   OR REPLACE VIEW \"public\".\"v_orders\"  AS\n  SELECT id FROM public.orders;",
	}
	stgSnap.Sequences["public.orders_id_seq"] = pgCompareGenericObj{
		Key: "sequence:public.orders_id_seq", Category: "sequence", Schema: "public", Name: "orders_id_seq",
		Definition: `CREATE SEQUENCE IF NOT EXISTS "public"."orders_id_seq";`,
		Attrs:      map[string]string{"LastValue": "99"},
	}

	// QA fails to connect (unreachable) -> should NOT crash report
	errs := map[string]error{"qa": errors.New("connection refused")}

	opts := PgMultiCompareOptions{
		ScopeMode:           "full",
		IncludeTables:       true,
		IncludeViews:        true,
		IncludeSequences:    true,
		RowCountMode:        "exact",
		IncludeDataChecksum: true,
		IgnoreWhitespace:    true,
		IgnoreSequenceValue: true,
	}

	report := buildMultiCompareReport(
		"prod",
		targets,
		map[string]*pgMultiSnapshot{"prod": prodSnap, "stg": stgSnap},
		errs,
		map[string]int64{"prod": 10, "stg": 12, "qa": 4},
		opts,
	)

	// 3 objects: table public.orders, schema public, view public.v_orders, seq public.orders_id_seq => 4 objects
	if report.TotalObjects != 4 {
		t.Fatalf("TotalObjects = %d, want 4", report.TotalObjects)
	}

	rowMap := map[string]PgCompareObjectRow{}
	for _, r := range report.Rows {
		rowMap[r.Key] = r
	}

	// Table should be mismatch on STG with breaking flag & ALTER COLUMN SQL
	tblRow := rowMap["table:public.orders"]
	if tblRow.OverallStatus != "mismatch" {
		t.Fatalf("table overall status = %q, want mismatch", tblRow.OverallStatus)
	}
	if !tblRow.IsBreaking {
		t.Fatalf("expected IsBreaking=true for type/NOT NULL mismatch")
	}
	stgCell := tblRow.Cells["stg"]
	if stgCell.Status != "mismatch" || !strings.Contains(stgCell.SyncSQL, "ALTER COLUMN \"total\" TYPE numeric(12,2)") {
		t.Fatalf("unexpected stg cell: %+v", stgCell)
	}
	qaCell := tblRow.Cells["qa"]
	if qaCell.Status != "error" {
		t.Fatalf("expected qa cell status=error, got %q", qaCell.Status)
	}

	// View with whitespace diff should match when IgnoreWhitespace=true
	if rowMap["view:public.v_orders"].OverallStatus != "match" {
		t.Fatalf("expected view to match when IgnoreWhitespace=true, got %q", rowMap["view:public.v_orders"].OverallStatus)
	}

	// Sequence with different LastValue should match when IgnoreSequenceValue=true
	if rowMap["sequence:public.orders_id_seq"].OverallStatus != "match" {
		t.Fatalf("expected sequence to match when IgnoreSequenceValue=true, got %q", rowMap["sequence:public.orders_id_seq"].OverallStatus)
	}

	// When IgnoreSequenceValue=false, sequence must mismatch
	optsStrictSeq := opts
	optsStrictSeq.IgnoreSequenceValue = false
	strictReport := buildMultiCompareReport(
		"prod",
		targets,
		map[string]*pgMultiSnapshot{"prod": prodSnap, "stg": stgSnap},
		errs,
		map[string]int64{"prod": 10, "stg": 12, "qa": 4},
		optsStrictSeq,
	)
	for _, r := range strictReport.Rows {
		if r.Key == "sequence:public.orders_id_seq" && r.OverallStatus != "mismatch" {
			t.Fatalf("expected sequence to mismatch when IgnoreSequenceValue=false, got %q", r.OverallStatus)
		}
	}

	// QA summary should report Connected=false and carry error string
	var foundQA bool
	for _, s := range report.Summaries {
		if s.TargetID == "qa" {
			foundQA = true
			if s.Connected || !strings.Contains(s.Error, "connection refused") {
				t.Fatalf("unexpected QA summary: %+v", s)
			}
		}
	}
	if !foundQA {
		t.Fatalf("missing QA summary")
	}
}

func TestMakeScopeMatchers_SchemaAndTableFilters(t *testing.T) {
	sf, tf := makeScopeMatchers(PgMultiCompareOptions{
		ScopeMode: "schemas",
		Schemas:   []string{"billing", "auth"},
	})
	if tf != nil || !scopeAllowsSchema("billing", sf) || scopeAllowsSchema("public", sf) {
		t.Fatalf("unexpected schema matcher behavior: %#v", sf)
	}

	sf2, tf2 := makeScopeMatchers(PgMultiCompareOptions{
		ScopeMode: "tables",
		Tables:    []string{"billing.invoices"},
	})
	if !scopeAllowsTable("billing", "invoices", sf2, tf2) {
		t.Fatalf("expected billing.invoices to be allowed")
	}
	if scopeAllowsTable("billing", "payments", sf2, tf2) {
		t.Fatalf("expected billing.payments to be excluded")
	}
}

func TestBuildDependencyOrderedSyncSQL_AndCommentsRisk(t *testing.T) {
	targets := []PgCompareTargetInput{
		{ID: "dev", Label: "DEV", Environment: "DEV", Database: "app_db", IsBaseline: true},
		{ID: "prod", Label: "PROD", Environment: "PROD", Database: "app_db", IsBaseline: false},
	}

	devSnap := newPgMultiSnapshot()
	devSnap.Schemas["billing"] = pgCompareGenericObj{
		Key: "schema:billing", Category: "schema", Schema: "billing", Name: "billing",
		Definition: `CREATE SCHEMA IF NOT EXISTS "billing";`,
	}
	devSnap.Tables["billing.invoices"] = pgCompareTableMeta{
		Schema: "billing", Name: "invoices", Kind: "BASE TABLE", Comment: "Customer billing ledger",
		Columns: []pgCompareColumnMeta{
			{Ordinal: 1, Name: "id", DataType: "bigint", IsNullable: false, Comment: "Primary surrogate key"},
		},
		Definition: `CREATE TABLE IF NOT EXISTS "billing"."invoices" ("id" bigint NOT NULL);`,
	}
	devSnap.Constraint["billing.invoices.pk_invoices"] = pgCompareGenericObj{
		Key: "constraint:billing.invoices.pk_invoices", Category: "constraint", Schema: "billing", Name: "pk_invoices",
		ParentTable: "billing.invoices",
		Definition:  `ALTER TABLE "billing"."invoices" ADD CONSTRAINT "pk_invoices" PRIMARY KEY (id);`,
	}
	devSnap.Constraint["billing.invoices.fk_invoices_user"] = pgCompareGenericObj{
		Key: "constraint:billing.invoices.fk_invoices_user", Category: "constraint", Schema: "billing", Name: "fk_invoices_user",
		ParentTable: "billing.invoices",
		Definition:  `ALTER TABLE "billing"."invoices" ADD CONSTRAINT "fk_invoices_user" FOREIGN KEY (id) REFERENCES public.users(id);`,
	}
	devSnap.Indexes["billing.invoices.idx_invoices_id"] = pgCompareGenericObj{
		Key: "index:billing.invoices.idx_invoices_id", Category: "index", Schema: "billing", Name: "idx_invoices_id",
		ParentTable: "billing.invoices",
		Definition:  `CREATE INDEX idx_invoices_id ON billing.invoices USING btree (id)`,
	}

	prodSnap := newPgMultiSnapshot()
	prodSnap.Tables["billing.invoices"] = pgCompareTableMeta{
		Schema: "billing", Name: "invoices", Kind: "BASE TABLE", Comment: "",
		Columns: []pgCompareColumnMeta{
			{Ordinal: 1, Name: "id", DataType: "bigint", IsNullable: false, Comment: ""},
		},
		Definition: `CREATE TABLE IF NOT EXISTS "billing"."invoices" ("id" bigint NOT NULL);`,
	}
	prodSnap.Tables["billing.legacy_drop_me"] = pgCompareTableMeta{
		Schema:     "billing",
		Name:       "legacy_drop_me",
		Kind:       "BASE TABLE",
		Columns:    []pgCompareColumnMeta{{Ordinal: 1, Name: "x", DataType: "int", IsNullable: true}},
		Definition: `CREATE TABLE IF NOT EXISTS "billing"."legacy_drop_me" ("x" int);`,
	}

	opts := PgMultiCompareOptions{
		ScopeMode:          "full",
		IncludeTables:      true,
		IncludeConstraints: true,
		IncludeIndexes:     true,
		IgnoreComments:     false,
	}

	rep := buildMultiCompareReport(
		"dev",
		targets,
		map[string]*pgMultiSnapshot{"dev": devSnap, "prod": prodSnap},
		map[string]error{},
		map[string]int64{"dev": 5, "prod": 6},
		opts,
	)

	var prodSummary PgCompareDbSummary
	for _, s := range rep.Summaries {
		if s.TargetID == "prod" {
			prodSummary = s
		}
	}

	// Verify dependency order: Schema -> Tables/Comments -> PK -> FK -> COMMIT -> CONCURRENT INDEX -> BREAKING Drops
	syncSQL := prodSummary.SyncSQL
	posSchema := strings.Index(syncSQL, `CREATE SCHEMA IF NOT EXISTS "billing";`)
	posComment := strings.Index(syncSQL, `COMMENT ON TABLE "billing"."invoices"`)
	posPK := strings.Index(syncSQL, `PRIMARY KEY`)
	posFK := strings.Index(syncSQL, `FOREIGN KEY`)
	posCommit := strings.Index(syncSQL, `COMMIT;`)
	posIdx := strings.Index(syncSQL, `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_invoices_id`)
	posDrop := strings.Index(syncSQL, `DROP TABLE IF EXISTS "billing"."legacy_drop_me"`)

	if !(posSchema > 0 && posSchema < posComment && posComment < posPK && posPK < posFK && posFK < posCommit && posCommit < posIdx && posIdx < posDrop) {
		t.Fatalf("unexpected dependency order in SyncSQL:\n%s", syncSQL)
	}

	// Verify comment toggle ignores table/column comments when IgnoreComments=true
	optsIgnoreCmt := opts
	optsIgnoreCmt.IgnoreComments = true
	repNoCmt := buildMultiCompareReport(
		"dev",
		targets,
		map[string]*pgMultiSnapshot{"dev": devSnap, "prod": prodSnap},
		map[string]error{},
		map[string]int64{"dev": 5, "prod": 6},
		optsIgnoreCmt,
	)
	for _, r := range repNoCmt.Rows {
		if r.Key == "table:billing.invoices" && r.OverallStatus != "match" {
			t.Fatalf("expected billing.invoices to match when IgnoreComments=true, got %q (%s)", r.OverallStatus, r.DiffSummary)
		}
	}
}

func TestTimeTravelSnapshots_JSONRoundTripAndFilter(t *testing.T) {
	lastWeek := NewPgMultiSnapshot()
	lastWeek.Schemas["public"] = PgCompareGenericObj{
		Key: "schema:public", Category: "schema", Schema: "public", Name: "public",
		Definition: `CREATE SCHEMA IF NOT EXISTS "public";`,
	}
	lastWeek.Schemas["analytics"] = PgCompareGenericObj{
		Key: "schema:analytics", Category: "schema", Schema: "analytics", Name: "analytics",
		Definition: `CREATE SCHEMA IF NOT EXISTS "analytics";`,
	}
	lastWeek.Tables["public.customers"] = PgCompareTableMeta{
		Schema: "public", Name: "customers", Kind: "BASE TABLE",
		RowCount: int64Ptr(1200),
		Columns: []PgCompareColumnMeta{
			{Ordinal: 1, Name: "id", DataType: "bigint", IsNullable: false},
			{Ordinal: 2, Name: "email", DataType: "text", IsNullable: false},
		},
		Definition: `CREATE TABLE IF NOT EXISTS "public"."customers" ("id" bigint NOT NULL, "email" text NOT NULL);`,
	}
	lastWeek.Tables["analytics.events"] = PgCompareTableMeta{
		Schema: "analytics", Name: "events", Kind: "BASE TABLE",
		RowCount: int64Ptr(99999),
		Columns: []PgCompareColumnMeta{
			{Ordinal: 1, Name: "id", DataType: "bigint", IsNullable: false},
		},
		Definition: `CREATE TABLE IF NOT EXISTS "analytics"."events" ("id" bigint NOT NULL);`,
	}

	raw, err := json.Marshal(lastWeek)
	if err != nil {
		t.Fatalf("marshal snapshot: %v", err)
	}
	var decoded PgMultiSnapshot
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal snapshot: %v", err)
	}

	today := NewPgMultiSnapshot()
	today.Schemas["public"] = decoded.Schemas["public"]
	today.Schemas["analytics"] = decoded.Schemas["analytics"]
	today.Tables["public.customers"] = PgCompareTableMeta{
		Schema: "public", Name: "customers", Kind: "BASE TABLE",
		RowCount: int64Ptr(1350),
		Columns: []PgCompareColumnMeta{
			{Ordinal: 1, Name: "id", DataType: "bigint", IsNullable: false},
			{Ordinal: 2, Name: "email", DataType: "text", IsNullable: false},
			{Ordinal: 3, Name: "tier", DataType: "text", IsNullable: true},
		},
		Definition: `CREATE TABLE IF NOT EXISTS "public"."customers" ("id" bigint NOT NULL, "email" text NOT NULL, "tier" text);`,
	}
	today.Tables["analytics.events"] = decoded.Tables["analytics.events"]

	resolved := []PgCompareResolvedTarget{
		{
			PgCompareTargetInput: PgCompareTargetInput{
				ID: "snap_last_week", Label: "PROD · Last Week", ProfileID: "__snapshot__",
				Environment: "PROD", Database: "app_db", IsBaseline: true, SnapshotID: "s1",
			},
			PreloadedSnapshot: &decoded,
		},
		{
			PgCompareTargetInput: PgCompareTargetInput{
				ID: "snap_today", Label: "PROD · Today", ProfileID: "__snapshot__",
				Environment: "PROD", Database: "app_db", IsBaseline: false, SnapshotID: "s2",
			},
			PreloadedSnapshot: today,
		},
	}

	cat, err := LoadPgCompareScopeCatalog(context.Background(), resolved)
	if err != nil {
		t.Fatalf("LoadPgCompareScopeCatalog: %v", err)
	}
	if len(cat.Schemas) != 2 || len(cat.AllTables) != 2 {
		t.Fatalf("unexpected catalog from preloaded snapshots: %+v", cat)
	}

	rep, err := ComparePgDatabases(context.Background(), resolved, PgMultiCompareOptions{
		ScopeMode:     "schemas",
		Schemas:       []string{"public"},
		IncludeTables: true,
		RowCountMode:  "none",
	})
	if err != nil {
		t.Fatalf("ComparePgDatabases: %v", err)
	}
	// Only public schema + public.customers table should be compared
	if rep.TotalObjects != 2 {
		t.Fatalf("TotalObjects = %d, want 2 (public schema + public.customers)", rep.TotalObjects)
	}
	var custRow PgCompareObjectRow
	for _, r := range rep.Rows {
		if r.Key == "table:public.customers" {
			custRow = r
		}
	}
	if custRow.OverallStatus != "mismatch" || !strings.Contains(custRow.Cells["snap_today"].SyncSQL, `DROP COLUMN IF EXISTS "tier"`) {
		t.Fatalf("expected extra column tier detected in time-travel diff: %+v", custRow)
	}
	if custRow.Cells["snap_last_week"].RowCount != nil {
		t.Fatalf("expected RowCount cleared when RowCountMode=none")
	}
}

func TestParseSSHCompareOutput(t *testing.T) {
	raw := strings.Join([]string{
		`SCHEMAS:[{"ns":"core"},{"ns":"public"}]`,
		`TABLES:[{"schema":"core","tbl":"users","kind":"BASE TABLE","est_rows":12,"tbl_comment":"","att_num":1,"col_name":"id","data_type":"bigint","is_nullable":false,"def_val":"","identity":"a","generated":"","col_comment":""}]`,
		`ROWCOUNTS:[{"k":"core.users","cnt":42}]`,
		`CHECKSUMS:[{"k":"core.users","h":"abc123"}]`,
		`INDEXES:[{"s":"core","t":"users","n":"users_pkey","d":"CREATE UNIQUE INDEX users_pkey ON core.users USING btree (id)"}]`,
	}, "\n")

	snap := parseSSHCompareOutput(raw, PgMultiCompareOptions{
		ScopeMode:           "full",
		IncludeTables:       true,
		IncludeIndexes:      true,
		RowCountMode:        "exact",
		IncludeDataChecksum: true,
	})
	if len(snap.Schemas) != 2 {
		t.Fatalf("expected 2 schemas, got %d", len(snap.Schemas))
	}
	tbl, ok := snap.Tables["core.users"]
	if !ok || len(tbl.Columns) != 1 || tbl.RowCount == nil || *tbl.RowCount != 42 || tbl.DataHash != "abc123" {
		t.Fatalf("unexpected parsed table: %+v ok=%v", tbl, ok)
	}
	if _, ok := snap.Indexes["core.users.users_pkey"]; !ok {
		t.Fatalf("expected users_pkey index")
	}

	applySSHRowCountsOutput(snap, "ROWCOUNTS:[{\"k\":\"core.users\",\n \"cnt\":99}]")
	if got := snap.Tables["core.users"].RowCount; got == nil || *got != 99 {
		t.Fatalf("expected updated parallel row count 99, got %v", got)
	}

	// Verify multi-line json_agg-style payloads also parse cleanly
	multiLineRaw := "SCHEMAS:[{\"ns\":\"core\"},\n {\"ns\":\"mcq\"},\n {\"ns\":\"public\"}]\nTABLES:[{\"schema\":\"core\",\"tbl\":\"users\",\"kind\":\"BASE TABLE\",\"est_rows\":5,\"tbl_comment\":\"\",\"att_num\":1,\"col_name\":\"id\",\"data_type\":\"bigint\",\"is_nullable\":false,\"def_val\":\"\",\"identity\":\"a\",\"generated\":\"\",\"col_comment\":\"\"}]\n"
	snap2 := parseSSHCompareOutput(multiLineRaw, PgMultiCompareOptions{
		ScopeMode:     "full",
		IncludeTables: true,
	})
	if len(snap2.Schemas) != 3 || len(snap2.Tables) != 1 {
		t.Fatalf("expected 3 schemas and 1 table from multi-line payload, got schemas=%d tables=%d", len(snap2.Schemas), len(snap2.Tables))
	}
}
