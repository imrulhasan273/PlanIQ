import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSelectedSyncSQL,
  computeLineDiff,
  computeSplitDiff,
  generateCompareCSV,
  generateCompareHTML,
  generateCompareMarkdown,
} from '../../components/pg/backup/utils/compareExport';
import { PgMultiCompareReport } from '../../types/pgCompare';

test('computeLineDiff marks added and removed lines accurately', () => {
  const base = 'SELECT\n  id,\n  email,\nFROM users;';
  const tgt = 'SELECT\n  id,\n  email,\n  created_at\nFROM users;';
  const diff = computeLineDiff(base, tgt);

  assert.equal(diff.filter((d) => d.kind === 'add').length, 1);
  assert.equal(diff.filter((d) => d.kind === 'remove').length, 0);
  const added = diff.find((d) => d.kind === 'add');
  assert.equal(added?.text.trim(), 'created_at');
});

test('export generators produce valid CSV, Markdown, and HTML', () => {
  const sampleReport: PgMultiCompareReport = {
    generatedAt: '2026-12-02T14:00:00Z',
    baselineId: 'prod',
    baselineLabel: 'PROD (app)',
    scopeMode: 'schemas',
    selectedSchemas: ['public'],
    durationMs: 42,
    totalObjects: 2,
    matchedObjects: 1,
    mismatchedObjects: 1,
    missingObjects: 0,
    extraObjects: 0,
    overallParityPercent: 50,
    summaries: [
      {
        targetId: 'prod',
        label: 'PROD (app)',
        environment: 'PROD',
        database: 'app',
        isBaseline: true,
        connected: true,
        durationMs: 20,
        totalObjects: 2,
        matched: 2,
        mismatched: 0,
        missing: 0,
        extra: 0,
        parityPercent: 100,
        syncSql: '',
      },
      {
        targetId: 'stg',
        label: 'STG (app)',
        environment: 'STG',
        database: 'app',
        isBaseline: false,
        connected: true,
        durationMs: 22,
        totalObjects: 2,
        matched: 1,
        mismatched: 1,
        missing: 0,
        extra: 0,
        parityPercent: 50,
        syncSql: 'ALTER TABLE "public"."users" ADD COLUMN "bio" text;',
      },
    ],
    rows: [
      {
        key: 'table:public.users',
        category: 'table',
        schema: 'public',
        name: 'users',
        overallStatus: 'mismatch',
        riskLevel: 'caution',
        diffSummary: 'missing column',
        cells: {
          prod: { status: 'match', summary: '3 cols', definition: '' },
          stg: {
            status: 'mismatch',
            summary: '≠ Drifted (1 col diff)',
            definition: '',
            syncSql: 'ALTER TABLE "public"."users" ADD COLUMN IF NOT EXISTS "bio" text;',
          },
        },
      },
      {
        key: 'index:public.users.idx_users_bio',
        category: 'index',
        schema: 'public',
        name: 'idx_users_bio',
        parentTable: 'public.users',
        overallStatus: 'missing',
        riskLevel: 'safe',
        diffSummary: 'Missing in target DB(s)',
        cells: {
          prod: { status: 'match', summary: 'Present (Baseline)', definition: '' },
          stg: {
            status: 'missing',
            summary: '✗ Missing in Target',
            definition: '',
            syncSql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_bio ON public.users USING btree (bio);',
          },
        },
      },
      {
        key: 'schema:public',
        category: 'schema',
        schema: 'public',
        name: 'public',
        overallStatus: 'match',
        diffSummary: 'All reachable databases are identical',
        cells: {
          prod: { status: 'match', summary: 'Present (Baseline)', definition: '' },
          stg: { status: 'match', summary: '✓ Identical', definition: '' },
        },
      },
    ],
  };

  const csv = generateCompareCSV(sampleReport);
  assert.ok(csv.includes('Overall Status,Risk Level,Category,Schema,Object'));
  assert.ok(csv.includes('mismatch,caution,table,public,users'));

  const md = generateCompareMarkdown(sampleReport);
  assert.ok(md.includes('# PlanIQ PostgreSQL Multi-DB Compare Report'));
  assert.ok(md.includes('public.users'));

  const html = generateCompareHTML(sampleReport);
  assert.ok(html.includes('<!DOCTYPE html>'));
  assert.ok(html.includes('PROD (app)'));
  assert.ok(html.includes('public.users'));

  const selectiveSql = buildSelectedSyncSQL(
    sampleReport,
    'stg',
    new Set(['table:public.users', 'index:public.users.idx_users_bio']),
  );
  const posBegin = selectiveSql.indexOf('BEGIN;');
  const posAlter = selectiveSql.indexOf('ADD COLUMN IF NOT EXISTS "bio"');
  const posCommit = selectiveSql.indexOf('COMMIT;');
  const posConcIdx = selectiveSql.indexOf('CREATE INDEX CONCURRENTLY');
  assert.ok(posBegin >= 0 && posBegin < posAlter && posAlter < posCommit && posCommit < posConcIdx);
});

test('computeSplitDiff pairs changed lines side-by-side', () => {
  const rows = computeSplitDiff('SELECT\n  id,\n  old_col\nFROM t;', 'SELECT\n  id,\n  new_col\nFROM t;');
  const changed = rows.filter((r) => r.kind === 'changed');
  assert.equal(changed.length, 1);
  assert.equal(changed[0].baseText.trim(), 'old_col');
  assert.equal(changed[0].tgtText.trim(), 'new_col');
});
