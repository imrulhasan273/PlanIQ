import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCreateIndexForFK,
  collectParentChainIds,
  computeERLayout,
  generateDBML,
  generateMermaidERD,
  getNeighborhoodIds,
} from '../../components/pg/rbac/utils/erLayoutAndExport';
import { PgERRelation, PgERTable } from '../../types/erDiagram';

const sampleTables: PgERTable[] = [
  {
    id: 'public.users',
    schema: 'public',
    name: 'users',
    kind: 'BASE TABLE',
    owner: 'postgres',
    rowEstimate: 1000,
    sizeBytes: 65536,
    rlsEnabled: false,
    forceRls: false,
    rlsPolicyCount: 0,
    hasPk: true,
    isJunctionTable: false,
    partitionCount: 0,
    roleAccessLevel: 'read_only',
    rolePrivileges: ['SELECT'],
    hasColumnPrivs: false,
    columns: [
      {
        ordinal: 1,
        name: 'id',
        dataType: 'bigint',
        isNullable: false,
        isPk: true,
        isFk: false,
        isUnique: true,
        isIndexed: true,
        roleCanSelect: true,
        roleCanInsert: false,
        roleCanUpdate: false,
      },
      {
        ordinal: 2,
        name: 'email',
        dataType: 'varchar(255)',
        isNullable: false,
        isPk: false,
        isFk: false,
        isUnique: true,
        isIndexed: true,
        roleCanSelect: true,
        roleCanInsert: false,
        roleCanUpdate: false,
      },
    ],
    indexes: [],
    checkConstraints: [],
  },
  {
    id: 'public.orders',
    schema: 'public',
    name: 'orders',
    kind: 'BASE TABLE',
    owner: 'postgres',
    rowEstimate: 5000,
    sizeBytes: 131072,
    rlsEnabled: true,
    forceRls: false,
    rlsPolicyCount: 1,
    hasPk: true,
    isJunctionTable: false,
    partitionCount: 0,
    roleAccessLevel: 'partial',
    rolePrivileges: ['SELECT'],
    hasColumnPrivs: false,
    columns: [
      {
        ordinal: 1,
        name: 'id',
        dataType: 'bigint',
        isNullable: false,
        isPk: true,
        isFk: false,
        isUnique: true,
        isIndexed: true,
        roleCanSelect: true,
        roleCanInsert: false,
        roleCanUpdate: false,
      },
      {
        ordinal: 2,
        name: 'user_id',
        dataType: 'bigint',
        isNullable: false,
        isPk: false,
        isFk: true,
        isUnique: false,
        isIndexed: false,
        roleCanSelect: true,
        roleCanInsert: false,
        roleCanUpdate: false,
      },
    ],
    indexes: [],
    checkConstraints: [],
  },
  {
    id: 'public.order_items',
    schema: 'public',
    name: 'order_items',
    kind: 'BASE TABLE',
    owner: 'postgres',
    rowEstimate: 25000,
    sizeBytes: 262144,
    rlsEnabled: false,
    forceRls: false,
    rlsPolicyCount: 0,
    hasPk: true,
    isJunctionTable: false,
    partitionCount: 0,
    roleAccessLevel: 'none',
    rolePrivileges: [],
    hasColumnPrivs: false,
    columns: [
      {
        ordinal: 1,
        name: 'id',
        dataType: 'bigint',
        isNullable: false,
        isPk: true,
        isFk: false,
        isUnique: true,
        isIndexed: true,
        roleCanSelect: false,
        roleCanInsert: false,
        roleCanUpdate: false,
      },
      {
        ordinal: 2,
        name: 'order_id',
        dataType: 'bigint',
        isNullable: false,
        isPk: false,
        isFk: true,
        isUnique: false,
        isIndexed: true,
        roleCanSelect: false,
        roleCanInsert: false,
        roleCanUpdate: false,
      },
    ],
    indexes: [],
    checkConstraints: [],
  },
];

const sampleRelations: PgERRelation[] = [
  {
    id: 'fk_orders_user',
    constraintName: 'fk_orders_user',
    sourceTable: 'public.orders',
    targetTable: 'public.users',
    sourceColumns: ['user_id'],
    targetColumns: ['id'],
    cardinality: '1:N',
    isSelfRef: false,
    isNullableFk: false,
    isUniqueFk: false,
    isIndexedFk: false,
    onDelete: 'CASCADE',
    onUpdate: 'NO ACTION',
  },
  {
    id: 'fk_items_order',
    constraintName: 'fk_items_order',
    sourceTable: 'public.order_items',
    targetTable: 'public.orders',
    sourceColumns: ['order_id'],
    targetColumns: ['id'],
    cardinality: '1:N',
    isSelfRef: false,
    isNullableFk: false,
    isUniqueFk: false,
    isIndexedFk: true,
    onDelete: 'CASCADE',
    onUpdate: 'NO ACTION',
  },
];

test('computeERLayout places connected tables hierarchically without overlap', () => {
  const boxes = computeERLayout(sampleTables, sampleRelations, 'hierarchical', 'standard');
  assert.ok(boxes['public.users'].x < boxes['public.orders'].x);
  assert.ok(boxes['public.orders'].x < boxes['public.order_items'].x);
});

test('getNeighborhoodIds and collectParentChainIds traverse FK graph accurately', () => {
  const hop1 = getNeighborhoodIds('public.order_items', sampleRelations, 1);
  assert.equal(hop1.has('public.orders'), true);
  assert.equal(hop1.has('public.users'), false);

  const hop2 = getNeighborhoodIds('public.order_items', sampleRelations, 2);
  assert.equal(hop2.has('public.users'), true);

  const chain = collectParentChainIds('public.order_items', sampleRelations);
  assert.deepEqual(chain, ['public.order_items', 'public.orders', 'public.users']);
});

test('generateMermaidERD, generateDBML, and buildCreateIndexForFK emit valid definitions', () => {
  const mermaid = generateMermaidERD(sampleTables, sampleRelations);
  assert.ok(mermaid.startsWith('erDiagram'));
  assert.ok(mermaid.includes('public_users ||--|{ public_orders : "fk_orders_user"'));
  assert.ok(mermaid.includes('varchar_255 email UK'));

  const dbml = generateDBML(sampleTables, sampleRelations);
  assert.ok(dbml.includes('Table "public"."orders"'));
  assert.ok(dbml.includes('Ref "fk_orders_user": "public"."orders".("user_id") > "public"."users".("id")'));

  const idxSql = buildCreateIndexForFK(sampleRelations[0]);
  assert.equal(
    idxSql,
    'CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_orders_user_id" ON "public"."orders" ("user_id");',
  );
});
