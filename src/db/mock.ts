import { getTableColumns, getTableName, SQL, type Table } from 'drizzle-orm';

type Row = Record<string, any>;
type TableStore = {
  nextId: number;
  rows: Row[];
};

const globalStore = globalThis as unknown as {
  __mockDrizzleTables?: Map<string, TableStore>;
};

const tablesStore: Map<string, TableStore> =
  globalStore.__mockDrizzleTables ?? new Map<string, TableStore>();
globalStore.__mockDrizzleTables = tablesStore;

function getStore(tableName: string): TableStore {
  let store = tablesStore.get(tableName);
  if (!store) {
    store = { nextId: 1, rows: [] };
    tablesStore.set(tableName, store);
  }
  return store;
}

const columnKeyCache = new WeakMap<object, Map<string, string>>();

function getColumnKeyMap(table: Table): Map<string, string> {
  let map = columnKeyCache.get(table);
  if (!map) {
    map = new Map<string, string>();
    const cols = getTableColumns(table);
    for (const [jsKey, col] of Object.entries(cols)) {
      map.set(col.name, jsKey);
    }
    columnKeyCache.set(table, map);
  }
  return map;
}

function getJsKeyForColumn(col: any): string {
  if (!col || !col.table) return col?.name ?? '';
  const map = getColumnKeyMap(col.table);
  return map.get(col.name) ?? col.name;
}

function resolveColumnValue(col: any, context: Map<string, Row>): any {
  const tName = getTableName(col.table);
  const row = context.get(tName);
  if (!row) return undefined;
  return row[getJsKeyForColumn(col)];
}

function isStringChunk(chunk: any): boolean {
  return chunk?.constructor?.name === 'StringChunk' || (Array.isArray(chunk?.value) && !('name' in chunk) && !('queryChunks' in chunk));
}

function isColumn(chunk: any): boolean {
  return Boolean(chunk && typeof chunk === 'object' && 'name' in chunk && 'table' in chunk);
}

function isSQL(chunk: any): boolean {
  return Boolean(chunk && typeof chunk === 'object' && Array.isArray(chunk.queryChunks));
}

function isParam(chunk: any): boolean {
  return Boolean(chunk && typeof chunk === 'object' && 'value' in chunk && !isStringChunk(chunk) && !isColumn(chunk) && !isSQL(chunk));
}

function likePatternToRegex(pattern: string): RegExp {
  let out = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\' && i + 1 < pattern.length) {
      const next = pattern[i + 1];
      out += next.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i++;
    } else if (ch === '%') {
      out += '.*';
    } else if (ch === '_') {
      out += '.';
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  out += '$';
  return new RegExp(out, 'is');
}

function evaluateCondition(expr: any, context: Map<string, Row>): boolean {
  if (!expr) return true;
  if (!isSQL(expr)) return Boolean(expr);

  const chunks = expr.queryChunks as any[];

  // Unwrap parenthesized single SQL chunk: ['(', SQL, ')']
  if (
    chunks.length === 3 &&
    isStringChunk(chunks[0]) &&
    chunks[0].value.join('') === '(' &&
    isSQL(chunks[1]) &&
    isStringChunk(chunks[2]) &&
    chunks[2].value.join('') === ')'
  ) {
    return evaluateCondition(chunks[1], context);
  }

  // Check if this is an AND / OR compound SQL: SQL (' and ' | ' or ') SQL ...
  const hasAnd = chunks.some((c) => isStringChunk(c) && c.value.join('').trim() === 'and');
  if (hasAnd) {
    const subExprs = chunks.filter((c) => isSQL(c));
    return subExprs.every((sub) => evaluateCondition(sub, context));
  }

  const hasOr = chunks.some((c) => isStringChunk(c) && c.value.join('').trim() === 'or');
  if (hasOr) {
    const subExprs = chunks.filter((c) => isSQL(c));
    return subExprs.some((sub) => evaluateCondition(sub, context));
  }

  // Raw literal true / false
  const joinedStrings = chunks
    .filter((c) => isStringChunk(c))
    .map((c) => c.value.join(''))
    .join('')
    .trim()
    .toLowerCase();

  if (chunks.length === 1 && joinedStrings === 'true') return true;
  if (chunks.length === 1 && joinedStrings === 'false') return false;

  // Binary / unary column expressions
  const colIdx = chunks.findIndex((c) => isColumn(c));
  if (colIdx !== -1) {
    const leftCol = chunks[colIdx];
    const leftVal = resolveColumnValue(leftCol, context);
    const opStr = chunks
      .slice(colIdx + 1)
      .filter((c) => isStringChunk(c))
      .map((c) => c.value.join(''))
      .join('')
      .trim()
      .toLowerCase();

    if (opStr === 'is not null') {
      return leftVal !== null && leftVal !== undefined;
    }
    if (opStr === 'is null') {
      return leftVal === null || leftVal === undefined;
    }

    const rightChunk = chunks.slice(colIdx + 1).find((c) => !isStringChunk(c));
    let rightVal: any;
    if (isColumn(rightChunk)) {
      rightVal = resolveColumnValue(rightChunk, context);
    } else if (Array.isArray(rightChunk)) {
      rightVal = rightChunk.map((item) => (isParam(item) ? item.value : item));
    } else if (isParam(rightChunk)) {
      rightVal = rightChunk.value;
    } else {
      rightVal = rightChunk;
    }

    if (opStr.startsWith('=')) {
      return leftVal === rightVal;
    }
    if (opStr === '!=' || opStr === '<>') {
      return leftVal !== rightVal;
    }
    if (opStr.startsWith('ilike')) {
      if (leftVal === null || leftVal === undefined) return false;
      return likePatternToRegex(String(rightVal)).test(String(leftVal));
    }
    if (opStr.startsWith('like')) {
      if (leftVal === null || leftVal === undefined) return false;
      return likePatternToRegex(String(rightVal)).test(String(leftVal));
    }
    if (opStr.startsWith('in')) {
      const arr = Array.isArray(rightVal) ? rightVal : [];
      return arr.includes(leftVal);
    }
  }

  return true;
}

function applyDefaults(table: Table, input: Row, store: TableStore): Row {
  const cols = getTableColumns(table);
  const row: Row = {};
  const now = new Date();
  for (const [jsKey, col] of Object.entries(cols)) {
    if (input[jsKey] !== undefined) {
      row[jsKey] = input[jsKey];
    } else if ((col as any).columnType === 'PgSerial') {
      row[jsKey] = store.nextId++;
    } else if (col.hasDefault) {
      if (col.default !== undefined && !(col.default instanceof SQL)) {
        row[jsKey] = typeof col.default === 'object' && col.default !== null
          ? structuredClone(col.default)
          : col.default;
      } else if (col.default instanceof SQL || jsKey === 'createdAt' || jsKey === 'updatedAt') {
        row[jsKey] = now;
      } else {
        row[jsKey] = null;
      }
    } else {
      row[jsKey] = null;
    }
  }
  // Ensure id is incremented even if explicitly passed
  if (typeof row['id'] === 'number' && row['id'] >= store.nextId) {
    store.nextId = row['id'] + 1;
  }
  return row;
}

function evalUpdateValue(val: any, row: Row, table: Table): any {
  if (!isSQL(val)) return val;
  const chunks = val.queryChunks as any[];
  const rawSql = chunks
    .map((c) => {
      if (isStringChunk(c)) return c.value.join('');
      if (isColumn(c)) return `COL(${getJsKeyForColumn(c)})`;
      if (isParam(c)) return `PARAM(${JSON.stringify(c.value)})`;
      return '';
    })
    .join('');

  // Handle specific SQL patterns used in server.ts OCR job progress updates
  if (rawSql.includes('LEAST(')) {
    const cols = chunks.filter((c) => isColumn(c)).map((c) => getJsKeyForColumn(c));
    const maxVal = Number(row[cols[0]] ?? 1);
    const curVal = Number(row[cols[1]] ?? 0);
    return Math.min(maxVal, curVal + 1);
  }
  if (rawSql.includes('CASE WHEN')) {
    const cols = chunks.filter((c) => isColumn(c)).map((c) => getJsKeyForColumn(c));
    const processed = Number(row[cols[0]] ?? 0) + 1;
    const total = Number(row[cols[1]] ?? 1);
    return processed >= total ? 'needs_review' : 'processing';
  }
  const colChunk = chunks.find((c) => isColumn(c));
  const paramChunk = chunks.find((c) => isParam(c));
  if (colChunk && paramChunk && rawSql.includes('+')) {
    const key = getJsKeyForColumn(colChunk);
    return Number(row[key] ?? 0) + Number(paramChunk.value ?? 0);
  }

  return row[getJsKeyForColumn(colChunk)] ?? null;
}

function isCountSql(expr: any): boolean {
  if (!isSQL(expr)) return false;
  const str = JSON.stringify(expr.queryChunks ?? []).toLowerCase();
  return str.includes('count');
}

function projectRow(
  selection: Record<string, any> | undefined,
  context: Map<string, Row>,
  primaryTableName: string,
  groupRows?: Map<string, Row>[]
): Row {
  if (!selection) {
    const primary = context.get(primaryTableName);
    return primary ? { ...primary } : {};
  }
  const out: Row = {};
  for (const [alias, target] of Object.entries(selection)) {
    if (isCountSql(target)) {
      out[alias] = groupRows ? groupRows.length : 1;
    } else if (isColumn(target)) {
      out[alias] = resolveColumnValue(target, context) ?? null;
    } else if (target && typeof target === 'object' && Symbol.for('drizzle:Name') in target) {
      const joinedTableName = getTableName(target as Table);
      out[alias] = context.get(joinedTableName) ?? null;
    } else if (target && typeof target === 'object') {
      // Could be a Drizzle PgTable passed directly (e.g. { bookmark: bookmarks, voter: voters })
      try {
        const tName = getTableName(target as Table);
        out[alias] = context.get(tName) ?? null;
      } catch {
        out[alias] = target;
      }
    } else {
      out[alias] = target;
    }
  }
  return out;
}

function parseOrderItem(expr: any): { tableName: string; key: string; dir: 'asc' | 'desc' } | null {
  if (isColumn(expr)) {
    return {
      tableName: getTableName(expr.table),
      key: getJsKeyForColumn(expr),
      dir: 'asc',
    };
  }
  if (isSQL(expr)) {
    const col = expr.queryChunks.find((c: any) => isColumn(c));
    const hasDesc = expr.queryChunks.some(
      (c: any) => isStringChunk(c) && c.value.join('').toLowerCase().includes('desc')
    );
    if (col) {
      return {
        tableName: getTableName(col.table),
        key: getJsKeyForColumn(col),
        dir: hasDesc ? 'desc' : 'asc',
      };
    }
  }
  return null;
}

class MockSelectBuilder implements PromiseLike<any[]> {
  private _selection?: Record<string, any>;
  private _distinct = false;
  private _fromTable!: Table;
  private _joins: Array<{ type: 'inner' | 'left'; table: Table; on: any }> = [];
  private _where?: any;
  private _groupByCols: any[] = [];
  private _orderByExprs: any[] = [];
  private _limit?: number;
  private _offset?: number;

  constructor(selection?: Record<string, any>, distinct = false) {
    this._selection = selection;
    this._distinct = distinct;
  }

  from(table: Table) {
    this._fromTable = table;
    return this;
  }

  innerJoin(table: Table, on: any) {
    this._joins.push({ type: 'inner', table, on });
    return this;
  }

  leftJoin(table: Table, on: any) {
    this._joins.push({ type: 'left', table, on });
    return this;
  }

  where(cond: any) {
    this._where = cond;
    return this;
  }

  groupBy(...cols: any[]) {
    this._groupByCols = cols;
    return this;
  }

  orderBy(...exprs: any[]) {
    this._orderByExprs = exprs;
    return this;
  }

  limit(n: number) {
    this._limit = n;
    return this;
  }

  offset(n: number) {
    this._offset = n;
    return this;
  }

  private execute(): any[] {
    const primaryName = getTableName(this._fromTable);
    const primaryRows = getStore(primaryName).rows;

    let contexts: Map<string, Row>[] = primaryRows.map((r) => {
      const m = new Map<string, Row>();
      m.set(primaryName, r);
      return m;
    });

    for (const join of this._joins) {
      const jName = getTableName(join.table);
      const jRows = getStore(jName).rows;
      const nextContexts: Map<string, Row>[] = [];
      for (const ctx of contexts) {
        let matchedAny = false;
        for (const jr of jRows) {
          const candidate = new Map(ctx);
          candidate.set(jName, jr);
          if (evaluateCondition(join.on, candidate)) {
            matchedAny = true;
            nextContexts.push(candidate);
          }
        }
        if (!matchedAny && join.type === 'left') {
          nextContexts.push(new Map(ctx));
        }
      }
      contexts = nextContexts;
    }

    if (this._where) {
      contexts = contexts.filter((ctx) => evaluateCondition(this._where, ctx));
    }

    // Aggregate count(*) without groupBy
    if (
      this._selection &&
      this._groupByCols.length === 0 &&
      Object.values(this._selection).some((v) => isCountSql(v))
    ) {
      const dummyCtx = contexts[0] ?? new Map<string, Row>();
      const row = projectRow(this._selection, dummyCtx, primaryName, contexts);
      return [row];
    }

    let results: any[];

    if (this._groupByCols.length > 0) {
      const groups = new Map<string, Map<string, Row>[]>();
      for (const ctx of contexts) {
        const keyParts = this._groupByCols.map((col) =>
          JSON.stringify(resolveColumnValue(col, ctx) ?? null)
        );
        const gKey = keyParts.join('|');
        const list = groups.get(gKey) ?? [];
        list.push(ctx);
        groups.set(gKey, list);
      }
      results = Array.from(groups.values()).map((groupList) =>
        projectRow(this._selection, groupList[0], primaryName, groupList)
      );
    } else {
      if (this._orderByExprs.length > 0) {
        const parsedOrders = this._orderByExprs
          .map(parseOrderItem)
          .filter((o): o is NonNullable<typeof o> => Boolean(o));

        contexts.sort((a, b) => {
          for (const ord of parsedOrders) {
            const va = a.get(ord.tableName)?.[ord.key];
            const vb = b.get(ord.tableName)?.[ord.key];
            if (va === vb) continue;
            if (va === null || va === undefined) return ord.dir === 'asc' ? 1 : -1;
            if (vb === null || vb === undefined) return ord.dir === 'asc' ? -1 : 1;
            const cmp =
              va instanceof Date && vb instanceof Date
                ? va.getTime() - vb.getTime()
                : typeof va === 'number' && typeof vb === 'number'
                  ? va - vb
                  : String(va).localeCompare(String(vb));
            if (cmp !== 0) return ord.dir === 'asc' ? cmp : -cmp;
          }
          return 0;
        });
      }

      results = contexts.map((ctx) => projectRow(this._selection, ctx, primaryName));

      if (this._distinct) {
        const seen = new Set<string>();
        results = results.filter((row) => {
          const sig = JSON.stringify(row);
          if (seen.has(sig)) return false;
          seen.add(sig);
          return true;
        });
      }
    }

    const start = this._offset ?? 0;
    const end = this._limit !== undefined ? start + this._limit : undefined;
    return results.slice(start, end);
  }

  then<TResult1 = any[], TResult2 = never>(
    onfulfilled?: ((value: any[]) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
  ): PromiseLike<TResult1 | TResult2> {
    try {
      const res = this.execute();
      return Promise.resolve(res).then(onfulfilled, onrejected);
    } catch (err) {
      return Promise.reject(err).then(onfulfilled, onrejected);
    }
  }
}

class MockInsertBuilder implements PromiseLike<any[]> {
  private _table: Table;
  private _values: Row[] = [];
  private _conflictTarget?: any;
  private _conflictSet?: Row;
  private _returningFields?: Record<string, any>;

  constructor(table: Table) {
    this._table = table;
  }

  values(vals: Row | Row[]) {
    this._values = Array.isArray(vals) ? vals : [vals];
    return this;
  }

  onConflictDoUpdate(opts: { target: any; set: Row }) {
    this._conflictTarget = opts.target;
    this._conflictSet = opts.set;
    return this;
  }

  returning(fields?: Record<string, any>) {
    this._returningFields = fields;
    return this;
  }

  private project(row: Row): Row {
    if (!this._returningFields) return { ...row };
    const out: Row = {};
    for (const [alias, target] of Object.entries(this._returningFields)) {
      if (isColumn(target)) {
        out[alias] = row[getJsKeyForColumn(target)] ?? null;
      }
    }
    return out;
  }

  private execute(): Row[] {
    const tName = getTableName(this._table);
    const store = getStore(tName);
    const inserted: Row[] = [];

    for (const item of this._values) {
      if (this._conflictTarget && this._conflictSet) {
        const targetKey = getJsKeyForColumn(this._conflictTarget);
        const existing = store.rows.find((r) => r[targetKey] === item[targetKey]);
        if (existing) {
          const before = { ...existing };
          for (const [k, v] of Object.entries(this._conflictSet)) {
            if (v !== undefined) {
              existing[k] = evalUpdateValue(v, before, this._table);
            }
          }
          inserted.push(this.project(existing));
          continue;
        }
      }
      if (tName === 'users') {
        const dupUid = item['uid'] && store.rows.some((r) => r['uid'] === item['uid']);
        const dupUsername =
          item['username'] && store.rows.some((r) => r['username'] === item['username']);
        if (dupUid || dupUsername) {
          throw new Error('Unique constraint violation on users');
        }
      }
      const row = applyDefaults(this._table, item, store);
      store.rows.push(row);
      inserted.push(this.project(row));
    }
    return inserted;
  }

  then<TResult1 = any[], TResult2 = never>(
    onfulfilled?: ((value: any[]) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
  ): PromiseLike<TResult1 | TResult2> {
    try {
      return Promise.resolve(this.execute()).then(onfulfilled, onrejected);
    } catch (err) {
      return Promise.reject(err).then(onfulfilled, onrejected);
    }
  }
}

class MockUpdateBuilder implements PromiseLike<any[]> {
  private _table: Table;
  private _set: Row = {};
  private _where?: any;
  private _returningFields?: Record<string, any>;

  constructor(table: Table) {
    this._table = table;
  }

  set(patch: Row) {
    this._set = patch;
    return this;
  }

  where(cond: any) {
    this._where = cond;
    return this;
  }

  returning(fields?: Record<string, any>) {
    this._returningFields = fields;
    return this;
  }

  private project(row: Row): Row {
    if (!this._returningFields) return { ...row };
    const out: Row = {};
    for (const [alias, target] of Object.entries(this._returningFields)) {
      if (isColumn(target)) {
        out[alias] = row[getJsKeyForColumn(target)] ?? null;
      }
    }
    return out;
  }

  private execute(): Row[] {
    const tName = getTableName(this._table);
    const store = getStore(tName);
    const updated: Row[] = [];

    for (const row of store.rows) {
      const ctx = new Map<string, Row>([[tName, row]]);
      if (!this._where || evaluateCondition(this._where, ctx)) {
        const before = { ...row };
        for (const [k, v] of Object.entries(this._set)) {
          if (v !== undefined) {
            row[k] = evalUpdateValue(v, before, this._table);
          }
        }
        updated.push(this.project(row));
      }
    }
    return updated;
  }

  then<TResult1 = any[], TResult2 = never>(
    onfulfilled?: ((value: any[]) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
  ): PromiseLike<TResult1 | TResult2> {
    try {
      return Promise.resolve(this.execute()).then(onfulfilled, onrejected);
    } catch (err) {
      return Promise.reject(err).then(onfulfilled, onrejected);
    }
  }
}

class MockDeleteBuilder implements PromiseLike<any[]> {
  private _table: Table;
  private _where?: any;
  private _returningFields?: Record<string, any>;

  constructor(table: Table) {
    this._table = table;
  }

  where(cond: any) {
    this._where = cond;
    return this;
  }

  returning(fields?: Record<string, any>) {
    this._returningFields = fields;
    return this;
  }

  private project(row: Row): Row {
    if (!this._returningFields) return { ...row };
    const out: Row = {};
    for (const [alias, target] of Object.entries(this._returningFields)) {
      if (isColumn(target)) {
        out[alias] = row[getJsKeyForColumn(target)] ?? null;
      }
    }
    return out;
  }

  private execute(): Row[] {
    const tName = getTableName(this._table);
    const store = getStore(tName);
    const deleted: Row[] = [];
    const kept: Row[] = [];

    for (const row of store.rows) {
      const ctx = new Map<string, Row>([[tName, row]]);
      if (!this._where || evaluateCondition(this._where, ctx)) {
        deleted.push(row);
      } else {
        kept.push(row);
      }
    }
    store.rows = kept;

    if (deleted.length > 0) {
      const deletedIds = new Set(deleted.map((r) => r['id']).filter((id) => id !== undefined));
      if (tName === 'users') {
        for (const child of ['device_sessions', 'bookmarks', 'bookmark_groups', 'search_history']) {
          const childStore = tablesStore.get(child);
          if (childStore) {
            childStore.rows = childStore.rows.filter((r) => !deletedIds.has(r['userId']));
          }
        }
      } else if (tName === 'bookmark_groups') {
        const bmStore = tablesStore.get('bookmarks');
        if (bmStore) {
          for (const b of bmStore.rows) {
            if (deletedIds.has(b['groupId'])) b['groupId'] = null;
          }
        }
      } else if (tName === 'ocr_jobs') {
        const draftStore = tablesStore.get('ocr_draft_records');
        if (draftStore) {
          draftStore.rows = draftStore.rows.filter((r) => !deletedIds.has(r['jobId']));
        }
      }
    }

    return deleted.map((r) => this.project(r));
  }

  then<TResult1 = any[], TResult2 = never>(
    onfulfilled?: ((value: any[]) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
  ): PromiseLike<TResult1 | TResult2> {
    try {
      return Promise.resolve(this.execute()).then(onfulfilled, onrejected);
    } catch (err) {
      return Promise.reject(err).then(onfulfilled, onrejected);
    }
  }
}

export function createMockDb() {
  return {
    select(selection?: Record<string, any>) {
      return new MockSelectBuilder(selection, false);
    },
    selectDistinct(selection?: Record<string, any>) {
      return new MockSelectBuilder(selection, true);
    },
    insert(table: Table) {
      return new MockInsertBuilder(table);
    },
    update(table: Table) {
      return new MockUpdateBuilder(table);
    },
    delete(table: Table) {
      return new MockDeleteBuilder(table);
    },
    execute: async () => ({ rows: [] }),
  };
}
