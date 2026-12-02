package livedb

import (
	"testing"
)

func TestFinalizeERGraph_CardinalityIndexesJunctionAndGaps(t *testing.T) {
	graph := &PgERGraph{
		Database: "app_db",
		RoleName: "app_reader",
		Schemas:  []string{"public"},
		Tables: []PgERTable{
			{
				ID:              "public.users",
				Schema:          "public",
				Name:            "users",
				HasPK:           true,
				RoleAccessLevel: "none", // Missing grant for app_reader!
				Columns: []PgERColumn{
					{Ordinal: 1, Name: "id", DataType: "bigint", IsNullable: false},
				},
				Indexes: []PgERIndex{
					{Name: "users_pkey", IsPrimary: true, IsUnique: true, Columns: []string{"id"}},
				},
			},
			{
				ID:              "public.user_profiles",
				Schema:          "public",
				Name:            "user_profiles",
				HasPK:           true,
				RoleAccessLevel: "read_only",
				Columns: []PgERColumn{
					{Ordinal: 1, Name: "user_id", DataType: "bigint", IsNullable: false},
				},
				Indexes: []PgERIndex{
					{Name: "user_profiles_pkey", IsPrimary: true, IsUnique: true, Columns: []string{"user_id"}},
				},
			},
			{
				ID:              "public.orders",
				Schema:          "public",
				Name:            "orders",
				HasPK:           true,
				RoleAccessLevel: "read_only", // Role can read orders, NOT users -> dependency gap!
				Columns: []PgERColumn{
					{Ordinal: 1, Name: "id", DataType: "bigint", IsNullable: false},
					{Ordinal: 2, Name: "user_id", DataType: "bigint", IsNullable: false},
					{Ordinal: 3, Name: "referrer_id", DataType: "bigint", IsNullable: true},
				},
				Indexes: []PgERIndex{
					{Name: "orders_pkey", IsPrimary: true, IsUnique: true, Columns: []string{"id"}},
					// Notice: user_id is NOT indexed, referrer_id IS indexed
					{Name: "idx_orders_ref", IsPrimary: false, IsUnique: false, Columns: []string{"referrer_id"}},
				},
			},
			{
				ID:              "public.user_roles",
				Schema:          "public",
				Name:            "user_roles",
				HasPK:           true,
				RoleAccessLevel: "read_only",
				Columns: []PgERColumn{
					{Ordinal: 1, Name: "user_id", DataType: "bigint", IsNullable: false},
					{Ordinal: 2, Name: "role_id", DataType: "bigint", IsNullable: false},
				},
				Indexes: []PgERIndex{
					{Name: "user_roles_pkey", IsPrimary: true, IsUnique: true, Columns: []string{"user_id", "role_id"}},
				},
			},
			{
				ID:              "public.roles",
				Schema:          "public",
				Name:            "roles",
				HasPK:           true,
				RoleAccessLevel: "read_only",
				Columns: []PgERColumn{
					{Ordinal: 1, Name: "id", DataType: "bigint", IsNullable: false},
				},
				Indexes: []PgERIndex{
					{Name: "roles_pkey", IsPrimary: true, IsUnique: true, Columns: []string{"id"}},
				},
			},
			{
				ID:              "public.audit_scratch",
				Schema:          "public",
				Name:            "audit_scratch",
				HasPK:           false,
				RoleAccessLevel: "read_write",
				Columns: []PgERColumn{
					{Ordinal: 1, Name: "msg", DataType: "text", IsNullable: true},
				},
			},
		},
		Relations: []PgERRelation{
			{
				ID: "r_1to1", ConstraintName: "fk_profile_user",
				SourceTable: "public.user_profiles", TargetTable: "public.users",
				SourceColumns: []string{"user_id"}, TargetColumns: []string{"id"},
			},
			{
				ID: "r_1toN", ConstraintName: "fk_orders_user",
				SourceTable: "public.orders", TargetTable: "public.users",
				SourceColumns: []string{"user_id"}, TargetColumns: []string{"id"},
			},
			{
				ID: "r_01toN_self", ConstraintName: "fk_orders_ref",
				SourceTable: "public.orders", TargetTable: "public.orders",
				SourceColumns: []string{"referrer_id"}, TargetColumns: []string{"id"},
			},
			{
				ID: "r_junc1", ConstraintName: "fk_ur_user",
				SourceTable: "public.user_roles", TargetTable: "public.users",
				SourceColumns: []string{"user_id"}, TargetColumns: []string{"id"},
			},
			{
				ID: "r_junc2", ConstraintName: "fk_ur_role",
				SourceTable: "public.user_roles", TargetTable: "public.roles",
				SourceColumns: []string{"role_id"}, TargetColumns: []string{"id"},
			},
		},
	}

	pkCols := map[string][]string{
		"public.users":         {"id"},
		"public.user_profiles": {"user_id"},
		"public.orders":        {"id"},
		"public.user_roles":    {"user_id", "role_id"},
		"public.roles":         {"id"},
	}
	uqCols := map[string][][]string{}

	finalizeERGraph(graph, pkCols, uqCols)

	relMap := map[string]PgERRelation{}
	for _, r := range graph.Relations {
		relMap[r.ID] = r
	}

	if relMap["r_1to1"].Cardinality != "1:1" {
		t.Fatalf("r_1to1 cardinality = %q, want 1:1", relMap["r_1to1"].Cardinality)
	}
	if relMap["r_1toN"].Cardinality != "1:N" {
		t.Fatalf("r_1toN cardinality = %q, want 1:N", relMap["r_1toN"].Cardinality)
	}
	if relMap["r_01toN_self"].Cardinality != "0..1:N" {
		t.Fatalf("r_01toN_self cardinality = %q, want 0..1:N", relMap["r_01toN_self"].Cardinality)
	}
	if relMap["r_1toN"].IsIndexedFK {
		t.Fatalf("expected r_1toN (orders.user_id) to be flagged as unindexed FK")
	}
	if !relMap["r_01toN_self"].IsIndexedFK {
		t.Fatalf("expected r_01toN_self (orders.referrer_id) to be detected as indexed FK")
	}
	if graph.NoPKTableCount != 1 {
		t.Fatalf("NoPKTableCount = %d, want 1", graph.NoPKTableCount)
	}

	tblMap := map[string]PgERTable{}
	for _, tb := range graph.Tables {
		tblMap[tb.ID] = tb
	}
	if !tblMap["public.user_roles"].IsJunctionTable {
		t.Fatalf("expected public.user_roles to be flagged as M:N junction table")
	}
	if len(tblMap["public.orders"].DependencyGaps) != 1 {
		t.Fatalf("expected 1 dependency gap on orders -> users, got %+v", tblMap["public.orders"].DependencyGaps)
	}
	if graph.DependencyGapCount != 3 {
		// user_profiles->users, orders->users, user_roles->users all lack users access
		t.Fatalf("DependencyGapCount = %d, want 3", graph.DependencyGapCount)
	}
}
