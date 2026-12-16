import { mkdir } from "node:fs/promises";
import * as lancedb from "@lancedb/lancedb";
import type { Table } from "@lancedb/lancedb";
import { Field, FixedSizeList, Float32, Float64, Schema, Utf8 } from "apache-arrow";
import type { DataType } from "apache-arrow";
import { CONFIG } from "../config";
import { planDuplicateIndexDrops, type DuplicateIndexAction } from "../core/index-dedupe";

/**
 * The DB record of a code chunk.
 * Fixed schema — tree-sitter metadata fields (symbolName, startLine ...) are
 * present in every record (LanceDB expects the same columns in all rows).
 *
 * `doc` / `doc_vector` (docstring embedding leg, 2.4.0): the symbol's
 * docstring/doc comment and its embedding. Null on chunks without a symbol
 * doc. Tables created before 2.4.0 lack these columns — `insertChunks` strips
 * the fields for those (legacy tables gain them on a full reindex).
 *
 * `id_terms` (identifier-part BM25 leg, S1 — see `src/core/idterms.ts`):
 * compound identifiers of the chunk split into subparts, lowercased and
 * space-joined, with the raw identifier kept first (`getUserName` →
 * `getusername get user name`). Null when the chunk has none. No embedding —
 * this column is only BM25-indexed. Tables created before it lack the column;
 * `insertChunks` strips the field for those (a full reindex adds it).
 */
export interface CodeRecord {
  id: string;
  filePath: string;
  content: string;
  vector: number[];
  language?: string;
  symbolName?: string;
  symbolType?: string;
  startLine?: number;
  endLine?: number;
  /** Docstring / doc comment of the symbol (null when none). */
  doc?: string | null;
  /** Embedding of `doc`, same model/dim as `vector` (null when no doc). */
  doc_vector?: number[] | null;
  /** Compound identifiers of the chunk split into subparts (null when none). */
  id_terms?: string | null;
  [key: string]: unknown; // for LanceDB Data compatibility
}

export interface SearchResult extends CodeRecord {
  /** Vector search distance (lower = closer). May be absent in FTS-only results. */
  _distance?: number;
  /** BM25 / RRF combined relevance score (higher = more relevant). */
  _score?: number;
  /** Second-stage reranker relevance (0–1, higher = more relevant). Present only when reranking ran. */
  _rerankScore?: number;
  /** This result matched via a docstring leg (doc_vector ANN or doc BM25). */
  _docHit?: boolean;
  /**
   * This result matched via the fuzzy symbol-name fallback of `find_symbol`
   * (S2 — n-gram FTS over `symbolName`) instead of an exact/prefix match.
   */
  fuzzy?: boolean;
}

/** Metadata filters that narrow search results. */
export interface SearchFilters {
  /** Language (e.g. "python", "typescript"). Exact match. */
  language?: string | undefined;
  /** Symbol type (e.g. "function", "class", "method"). Exact match. */
  symbolType?: string | undefined;
  /** File path pattern. The `*` wildcard is converted to SQL LIKE `%`. */
  pathGlob?: string | undefined;
}

let db: lancedb.Connection | null = null;

/** Opens the LanceDB connection (central DB_DIR). */
export async function initDB(): Promise<void> {
  await mkdir(CONFIG.DB_DIR, { recursive: true });
  db = await lancedb.connect(CONFIG.DB_DIR);
}

function getDB(): lancedb.Connection {
  if (!db) throw new Error("DB not initialized. initDB() must be called first.");
  return db;
}

/** Escapes single quotes for a SQL string literal. */
function sqlLit(s: string): string {
  return s.replace(/'/g, "''");
}

/**
 * Escapes a literal text to be used inside a LIKE pattern:
 * first single quotes (string literal), then LIKE meta characters (`\`, `%`, `_`).
 * `\` is used as the escape character → `ESCAPE '\'` must be added to the query.
 * Without this, the `_` (which means "any single character" in LIKE) in snake_case
 * symbol names leads to false positive matches (e.g. 'get_user' → 'getXuser').
 */
function sqlLikeLit(s: string): string {
  return s.replace(/'/g, "''").replace(/[\\%_]/g, "\\$&");
}

/** Standard ESCAPE suffix to append to LIKE queries. */
const LIKE_ESCAPE = ` ESCAPE '\\'`;

/**
 * Serializes write operations (insert/delete/createTable) to the same LanceDB
 * table on a per-project basis. Prevents the race where the watcher or concurrent
 * first-inserts try to create/modify the same table at the same time.
 * (The race between the background full-index job and the watcher is also
 * prevented by the `isBusy` check in IndexManager; this lock is an extra safeguard.)
 */
const tableWriteLocks = new Map<string, Promise<unknown>>();
function lockTable<T>(table: string, fn: () => Promise<T>): Promise<T> {
  const prev = tableWriteLocks.get(table) ?? Promise.resolve();
  // Don't break the chain even if the previous task failed (swallow the error, then run).
  const run = prev.then(fn, fn);
  tableWriteLocks.set(
    table,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

/**
 * Builds a LanceDB `where` SQL predicate from SearchFilters.
 * Returns undefined if there are no filters.
 */
export function buildWhere(filters?: SearchFilters): string | undefined {
  if (!filters) return undefined;
  const clauses: string[] = [];
  if (filters.language) clauses.push(`language = '${sqlLit(filters.language)}'`);
  if (filters.symbolType) clauses.push(`symbolType = '${sqlLit(filters.symbolType)}'`);
  if (filters.pathGlob) {
    // Simple glob → LIKE. Stored filePath values are ABSOLUTE and SQL '%' spans
    // '/', so the anchor depends on the leading character:
    //   starts with '/' → anchored at the absolute path start;
    //   otherwise       → '%' prepended (project-relative usage, e.g. 'src/*'
    //                     or 'docs/*', matches anywhere in the path).
    // '*' → '%'; '**/' → '*' ('%' spans '/', so it covers zero-or-more dirs);
    // '**' → '*'. With no wildcard, substring match (%...%) — the same with or
    // without the anchor.
    // First escape LIKE meta characters (\ % _), THEN turn glob '*' into '%';
    // this way a literal '_'/'%' in the path doesn't cause a false match.
    const anchored = filters.pathGlob.startsWith("/");
    const collapsed = filters.pathGlob.replace(/\*\*\//g, "*").replace(/\*\*/g, "*");
    const esc = collapsed.replace(/[\\%_]/g, "\\$&");
    const hasWildcard = esc.includes("*");
    const body = hasWildcard ? esc.replace(/\*/g, "%") : `%${esc}%`;
    const like = hasWildcard && !anchored ? `%${body}` : body;
    clauses.push(`filePath LIKE '${sqlLit(like)}'${LIKE_ESCAPE}`);
  }
  return clauses.length > 0 ? clauses.join(" AND ") : undefined;
}

/**
 * Adds chunks to the given table.
 *
 * Deletes old records **by filePath, not by id**: when a file changes and produces
 * FEWER chunks (code deleted/shortened), this prevents old high-index chunks
 * (`file#7`, `file#8`, ...) from remaining stale in the table. Although records
 * always belong to a single file, to be safe all distinct filePaths in the records
 * are cleaned up. The table is created if it does not exist.
 *
 * LEGACY COMPATIBILITY: tables created before 2.4.0 have no `doc`/`doc_vector`
 * columns and tables created before the `id_terms` column have none of those;
 * adding records with unknown fields fails at the Arrow layer, so the fields
 * are stripped for those tables (search skips the corresponding legs there too).
 * A full reindex recreates the table with the full schema.
 *
 * Writes are serialized per table (against a concurrent createTable race).
 */
export async function insertChunks(table: string, records: CodeRecord[]): Promise<void> {
  if (records.length === 0) return;
  const paths = [...new Set(records.map((r) => r.filePath))];
  return replaceFileRecords(table, records, paths);
}

/**
 * Replaces the rows of a whole SLICE of files in one commit pair.
 *
 * Full indexing used to call `insertChunks` once per file. Each call is two
 * LanceDB commits (delete + add), every commit writes a new dataset version
 * whose manifest lists every fragment — so a 13k-file index produced tens of
 * thousands of versions whose manifests grew ~linearly with the file count
 * (measured on the `projects` umbrella index: 20.7 GB on disk for 973 MB of
 * live data, and the last per-file commits ~40 ms each while the first ones
 * were ~8 ms). A batch of 64 files costs two commits instead of 128
 * (benchmark: 2,000 files × 13 chunks = 51 s per-file vs 0.9 s batched, and
 * 528 MB vs 82 MB on disk).
 *
 * `deletePaths` must contain EVERY file in the slice — including files that
 * produced no chunks (their stale rows must go). Records for files in the
 * slice are written after the delete, so the batch is atomic per filePath
 * just like `insertChunks`. The table is created by the first non-empty
 * batch; a delete-only batch on a missing table is a no-op.
 */
export async function replaceFileRecords(
  table: string,
  records: CodeRecord[],
  deletePaths: string[],
): Promise<void> {
  if (records.length === 0 && deletePaths.length === 0) return;
  const paths = [...new Set(deletePaths)];
  return lockTable(table, async () => {
    const conn = getDB();
    const names = await conn.tableNames();
    if (names.includes(table)) {
      const t = await conn.openTable(table);
      if (paths.length > 0) {
        const inList = paths.map((p) => `'${sqlLit(p)}'`).join(",");
        await t.delete(`filePath IN (${inList})`);
      }
      if (records.length > 0) await t.add(await stripUnknownColumns(t, records));
    } else if (records.length > 0) {
      await conn.createTable(table, records, { schema: arrowSchemaFor(records) });
    }
  });
}

/**
 * Explicit Arrow schema for table creation, mirroring what inference produced
 * for the original columns (number → Float64, string → Utf8, vector →
 * FixedSizeList(dim, Float32)) plus the nullable docstring columns and the
 * nullable identifier-terms column. Needed because inference cannot type an
 * all-null field — a `doc: null` row 0 would fail createTable with "Failed to
 * infer data type for field doc" (and `id_terms` is null just as often).
 * The vector dim comes from the batch's first non-null vector (always present —
 * the indexer skips chunks without a vector).
 */
function arrowSchemaFor(records: CodeRecord[]): lancedb.SchemaLike {
  const dim = records.find((r) => r.vector?.length)?.vector.length ?? 0;
  // The child field must be nullable too — doc_vector rows are null when a
  // chunk carries no doc.
  const vecType = new FixedSizeList(dim, new Field("item", new Float32(), true));
  // All fields nullable — inference-created tables are nullable too, and
  // doc / doc_vector / id_terms legitimately hold nulls.
  const f = (name: string, type: DataType): Field => new Field(name, type, true);
  return new Schema([
    f("id", new Utf8()),
    f("filePath", new Utf8()),
    f("content", new Utf8()),
    f("vector", vecType),
    f("language", new Utf8()),
    f("symbolName", new Utf8()),
    f("symbolType", new Utf8()),
    f("startLine", new Float64()),
    f("endLine", new Float64()),
    f("doc", new Utf8()),
    f("doc_vector", vecType),
    f("id_terms", new Utf8()),
  ]);
}

/**
 * Drops the optional columns a table predates (`doc`/`doc_vector` from before
 * 2.4.0, `id_terms` from before the identifier-part leg — LanceDB rejects
 * unknown fields with "Found field not in schema"). Tables carrying every
 * current column get the records back untouched.
 */
async function stripUnknownColumns(t: lancedb.Table, records: CodeRecord[]): Promise<CodeRecord[]> {
  const cols = new Set((await t.schema()).fields.map((f) => f.name));
  const dropDoc = !(cols.has("doc") && cols.has("doc_vector"));
  const dropIdTerms = !cols.has("id_terms");
  if (!dropDoc && !dropIdTerms) return records;
  return records.map((r) => {
    if (dropDoc && dropIdTerms) {
      const { doc, doc_vector, id_terms, ...rest } = r;
      void doc;
      void doc_vector;
      void id_terms;
      return rest as CodeRecord;
    }
    if (dropDoc) {
      const { doc, doc_vector, ...rest } = r;
      void doc;
      void doc_vector;
      return rest as CodeRecord;
    }
    const { id_terms, ...rest } = r;
    void id_terms;
    return rest as CodeRecord;
  });
}

/** Deletes all chunks belonging to a file. */
export async function deleteFileRecords(table: string, filePath: string): Promise<void> {
  return lockTable(table, async () => {
    const conn = getDB();
    const names = await conn.tableNames();
    if (!names.includes(table)) return;
    const t = await conn.openTable(table);
    await t.delete(`filePath = '${sqlLit(filePath)}'`);
  });
}

/**
 * Column names of a table (empty set when the table does not exist). Used to
 * adapt to legacy tables that predate the `doc` / `doc_vector` / `id_terms`
 * columns and to decide which search legs are available.
 */
export async function tableColumns(table: string): Promise<Set<string>> {
  const conn = getDB();
  const names = await conn.tableNames();
  if (!names.includes(table)) return new Set();
  const t = await conn.openTable(table);
  return new Set((await t.schema()).fields.map((f) => f.name));
}

/** Vector (semantic) search; with an optional metadata filter. */
export async function searchTable(
  table: string,
  queryVector: number[],
  limit = 5,
  where?: string,
  column: string = "vector",
): Promise<SearchResult[]> {
  const conn = getDB();
  const names = await conn.tableNames();
  if (!names.includes(table)) return [];
  const t = await conn.openTable(table);
  // The vector column is always explicit: once a table carries a second vector
  // column (`doc_vector`), LanceDB refuses to guess which one to search.
  // `nearestTo` (unlike `search`) is statically a VectorQuery, so `.column` typechecks.
  let q = t.query().nearestTo(queryVector).column(column).limit(limit);
  if (where) q = q.where(where);
  return (await q.toArray()) as SearchResult[];
}

/**
 * Full-text (BM25) search; with an optional metadata filter.
 * Requires an FTS index on the searched columns (returns empty if absent).
 * `columns` defaults to `content`; the docstring leg passes `doc` and the
 * identifier-part leg passes `id_terms` — each as its OWN call, because
 * `@lancedb/lancedb` 0.30 only searches the first column of the list ("For
 * now, only one column can be searched", verified against 0.30.0: a two-column
 * list silently ignores the rest).
 */
export async function searchTableText(
  table: string,
  queryText: string,
  limit = 5,
  where?: string,
  columns: string[] = ["content"],
): Promise<SearchResult[]> {
  const conn = getDB();
  const names = await conn.tableNames();
  if (!names.includes(table)) return [];
  const t = await conn.openTable(table);
  try {
    let q = t.query().fullTextSearch(queryText, { columns }).limit(limit);
    if (where) q = q.where(where);
    return (await q.toArray()) as SearchResult[];
  } catch {
    // If there is no FTS index or the query resolves to empty tokens: silently return empty.
    return [];
  }
}

/**
 * Search by symbol name (exact + prefix). Requires no vector/FTS; it is a small
 * `where` scan. It is the basis of the `find_symbol` tool.
 */
export async function searchSymbol(
  table: string,
  name: string,
  limit = 20,
  extraWhere?: string,
): Promise<SearchResult[]> {
  const conn = getDB();
  const names = await conn.tableNames();
  if (!names.includes(table)) return [];
  const t = await conn.openTable(table);
  const eq = sqlLit(name);
  const lk = sqlLikeLit(name);
  // Exact match, or methods that start with 'name' or are of the form 'Class.name'.
  // Literal '_'/'%' in LIKE patterns are escaped (ESCAPE '\') → no false positives
  // in snake_case symbol names.
  const clauses = [
    `symbolName = '${eq}'`,
    `symbolName LIKE '${lk}%'${LIKE_ESCAPE}`,
    `symbolName LIKE '%.${lk}'${LIKE_ESCAPE}`,
    `symbolName LIKE '%.${lk}%'${LIKE_ESCAPE}`,
  ];
  let where = `(${clauses.join(" OR ")})`;
  if (extraWhere) where = `${where} AND (${extraWhere})`;
  const rows = (await t.query().where(where).limit(limit).toArray()) as SearchResult[];
  return rows;
}

/**
 * N-gram size of the fuzzy symbol leg: `symbolName` is BM25-indexed as
 * character trigrams (min = max = 3), and a query word can only yield a
 * token when it is at least this many characters long. Both the index
 * configuration and the query-side gate derive from this one constant.
 */
export const SYMBOL_NGRAM_SIZE = 3;

/**
 * Pure query-side gate of the fuzzy symbol leg: would `name` produce at least
 * one n-gram token under the configured tokenizer? Words are split on every
 * non-alphanumeric run (`_`, `.`, `$`, whitespace — the boundaries the n-gram
 * analyzer treats as separators) and keep only runs of length ≥
 * `SYMBOL_NGRAM_SIZE`; a name of nothing shorter yields no tokens at all and
 * the FTS query would resolve to nothing ("ab", "x.y").
 */
export function hasNgramTokens(name: string): boolean {
  return name
    .split(/[^\p{L}\p{N}]+/u)
    .some((word) => [...word].length >= SYMBOL_NGRAM_SIZE);
}

/**
 * Fuzzy symbol-name search — the fallback tier of `find_symbol` (proposal S2).
 * When exact + prefix (`searchSymbol`) find nothing, this searches an FTS
 * index over `symbolName` configured with an n-gram (trigram) tokenizer: the
 * typo'd query `getUserNme` and the real `getUserName` share most trigrams,
 * so BM25 ranks the intended symbol first — with no embedding model involved.
 *
 * Gated on the index (tables whose index jobs never built the n-gram symbol
 * FTS — all tables from before S2 — return [] instead of erroring), on
 * `hasNgramTokens` (a token-less query is an empty FTS query), and wrapped in
 * a try/catch like every other FTS path. Results are ordered by BM25
 * relevance with a deterministic tie-break (`symbolName` ascending).
 *
 * Verified against `@lancedb/lancedb` 0.30.0: the n-gram tokenizer is
 * configurable (`Index.fts({ baseTokenizer: "ngram" })`), but a STRING query
 * does not apply it on the query side (it never becomes trigrams) — only a
 * structured `MatchQuery` tokenizes the query text with the column's
 * analyzer, so that is what this uses.
 */
export async function searchSymbolFuzzy(
  table: string,
  name: string,
  limit = 20,
  extraWhere?: string,
): Promise<SearchResult[]> {
  const conn = getDB();
  const names = await conn.tableNames();
  if (!names.includes(table)) return [];
  if (!hasNgramTokens(name)) return [];
  const t = await conn.openTable(table);
  const indexed = (await t.listIndices()).some(
    (ix) => ix.columns.includes("symbolName") && /fts|inverted/i.test(ix.indexType),
  );
  if (!indexed) return [];
  try {
    let q = t
      .query()
      .fullTextSearch(new lancedb.MatchQuery(name, "symbolName"), { columns: ["symbolName"] })
      .limit(limit);
    if (extraWhere) q = q.where(extraWhere);
    const rows = (await q.toArray()) as SearchResult[];
    const score = (r: SearchResult) =>
      typeof r._score === "number" && Number.isFinite(r._score) ? r._score : Number.NEGATIVE_INFINITY;
    return rows.sort((a, b) => {
      const sa = score(a);
      const sb = score(b);
      if (sa === sb) {
        // Deterministic tie-break (equal BM25 scores): symbol name ascending.
        return (a.symbolName ?? "") < (b.symbolName ?? "")
          ? -1
          : (a.symbolName ?? "") > (b.symbolName ?? "")
            ? 1
            : 0;
      }
      return sb - sa;
    });
  } catch {
    // No index (dropped mid-flight) or an unparseable query: honestly empty.
    return [];
  }
}

/** Lightweight chunk metadata (no vectors/content) for repo aggregation. */
export interface ChunkMeta {
  filePath: string;
  language?: string;
  symbolName?: string;
  symbolType?: string;
  startLine?: number;
  endLine?: number;
}

/**
 * Returns the metadata columns of every chunk in a table (no `vector`/`content`),
 * for repository overview aggregation. `maxRows` caps memory on huge tables.
 */
export async function tableMetadata(table: string, maxRows = 200000): Promise<ChunkMeta[]> {
  const conn = getDB();
  const names = await conn.tableNames();
  if (!names.includes(table)) return [];
  const t = await conn.openTable(table);
  const rows = (await t
    .query()
    .select(["filePath", "language", "symbolName", "symbolType", "startLine", "endLine"])
    .limit(maxRows)
    .toArray()) as ChunkMeta[];
  return rows;
}

/** Chunk metadata plus its full `content` (no vector). */
export interface ChunkMetaWithContent extends ChunkMeta {
  content?: string;
}

/**
 * Like `tableMetadata` but keeps `content` (selects explicit columns so the
 * large `vector` column is never pulled). The basis of dependency-graph and
 * dead-code analysis, both of which read each chunk's text in one pass.
 * `maxRows` caps memory on huge tables (and is surfaced as `truncated` upstream).
 */
export async function tableSymbolsWithContent(
  table: string,
  maxRows = 200000,
): Promise<ChunkMetaWithContent[]> {
  const conn = getDB();
  const names = await conn.tableNames();
  if (!names.includes(table)) return [];
  const t = await conn.openTable(table);
  const rows = (await t
    .query()
    .select(["filePath", "language", "symbolName", "symbolType", "startLine", "endLine", "content"])
    .limit(maxRows)
    .toArray()) as ChunkMetaWithContent[];
  return rows;
}

/**
 * One row read back from a table in migration order: everything needed to
 * re-embed and re-write the chunk, MINUS the embedding columns — `vector` and
 * `doc_vector` are re-derived against the target model, never copied between
 * models (they are not comparable across embedding spaces).
 */
export interface TableScanRow {
  filePath: string;
  content: string;
  language: string | null;
  symbolName: string | null;
  symbolType: string | null;
  startLine: number | null;
  endLine: number | null;
  /** Docstring / doc comment of the row (null when the table predates the column or the row has none). */
  doc: string | null;
}

export interface TableScanResult {
  rows: number;
  /** Aborted through the signal before the last batch was handed over. */
  aborted: boolean;
}

/**
 * Streams ALL rows of a table in bounded batches (offset paging — the dataset is
 * static for the duration of a scan: the O2 migration only writes to the shadow).
 * `onBatch` receives FILE-ALIGNED batches: one batch may span several files, but
 * a file's rows are never split across batches — `insertChunks` deletes by
 * `filePath` before adding, so a split would silently drop the file's earlier
 * rows. LanceDB storage order is not guaranteed to keep a file's rows contiguous,
 * so a file re-appearing after other files since it was emitted aborts the scan
 * with an error: the migration fails cleanly instead of copying a truncated file.
 * The optional abort signal is honored at batch boundaries (before each page and
 * before each `onBatch` call); rows handed over so far are exact.
 */
export async function scanTableBatches(
  table: string,
  rowsPerBatch: number,
  onBatch: (rows: TableScanRow[]) => Promise<void>,
  opts: { signal?: AbortSignal | undefined } = {},
): Promise<TableScanResult> {
  const conn = getDB();
  const names = await conn.tableNames();
  if (!names.includes(table)) return { rows: 0, aborted: false };
  const t = await conn.openTable(table);
  // `doc` lives only on current-schema tables; legacy tables scan with it null.
  const withDoc = (await tableColumns(table)).has("doc");
  const select = withDoc
    ? ["filePath", "content", "language", "symbolName", "symbolType", "startLine", "endLine", "doc"]
    : ["filePath", "content", "language", "symbolName", "symbolType", "startLine", "endLine"];

  const s = (v: unknown): string | null => (typeof v === "string" ? v : null);
  const n = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  const toRow = (raw: Record<string, unknown>): TableScanRow => ({
    // A row without a path cannot be re-identified by insertChunks' delete —
    // treat it as corrupt rather than emitting it.
    filePath: s(raw.filePath) ?? "",
    content: s(raw.content) ?? "",
    language: s(raw.language),
    symbolName: s(raw.symbolName),
    symbolType: s(raw.symbolType),
    startLine: n(raw.startLine),
    endLine: n(raw.endLine),
    doc: withDoc ? s(raw.doc) : null,
  });

  let offset = 0;
  let emitted = 0;
  let aborted = false;
  let openRows: TableScanRow[] = []; // the file group still accumulating (may continue on the next page)
  let batch: TableScanRow[] = []; // sealed file groups waiting for the next flush
  const seenFiles = new Set<string>(); // files sealed so far (contiguity guard)

  while (true) {
    if (opts.signal?.aborted) {
      aborted = true;
      break;
    }
    const page = (await t
      .query()
      .select(select)
      .limit(rowsPerBatch)
      .offset(offset)
      .toArray()) as unknown as Record<string, unknown>[];
    if (page.length === 0) break;
    offset += page.length;
    for (const raw of page) {
      const row = toRow(raw);
      if (!row.filePath) {
        throw new Error(`scanTableBatches: corrupt row without filePath in '${table}' — migration aborted`);
      }
      if (openRows.length > 0 && row.filePath !== openRows[0]!.filePath) {
        // The open file group ended (its last row was this page's previous row):
        // once the next file starts, the group can no longer grow.
        if (seenFiles.has(row.filePath)) {
          throw new Error(
            `scanTableBatches: '${row.filePath}' appears in more than one run in '${table}' ` +
              "(non-contiguous storage order) — migration aborted, original table intact",
          );
        }
        batch.push(...openRows);
        for (const r of openRows) seenFiles.add(r.filePath);
        openRows = [];
      }
      openRows.push(row);
    }
    // Flush only what is SEALED: the last group may still grow on the next page.
    while (batch.length >= rowsPerBatch) {
      const rows = batch;
      batch = [];
      if (opts.signal?.aborted) {
        aborted = true;
        break;
      }
      await onBatch(rows);
      emitted += rows.length;
    }
    if (aborted) break;
  }

  // End of table: seal the final group and hand over everything left. After an
  // abort the tail is withheld — the migration discards the partial shadow.
  batch.push(...openRows);
  openRows = [];
  if (!aborted && batch.length > 0) {
    const rows = batch;
    batch = [];
    if (opts.signal?.aborted) {
      aborted = true;
    } else {
      await onBatch(rows);
      emitted += rows.length;
    }
  }
  return { rows: emitted, aborted };
}

/**
 * Returns chunks whose `content` contains `term` as a substring (LIKE scan).
 * The basis of `find_references`: candidate chunks are fetched cheaply here, then
 * filtered to whole-identifier matches in JS. LIKE meta-characters are escaped.
 */
export async function searchContent(
  table: string,
  term: string,
  limit = 200,
  extraWhere?: string,
): Promise<SearchResult[]> {
  const conn = getDB();
  const names = await conn.tableNames();
  if (!names.includes(table)) return [];
  const t = await conn.openTable(table);
  const lk = sqlLikeLit(term);
  let where = `content LIKE '%${lk}%'${LIKE_ESCAPE}`;
  if (extraWhere) where = `${where} AND (${extraWhere})`;
  return (await t.query().where(where).limit(limit).toArray()) as SearchResult[];
}

/** Drops a table entirely (index removal). */
export async function dropTable(table: string): Promise<void> {
  const conn = getDB();
  const names = await conn.tableNames();
  if (names.includes(table)) await conn.dropTable(table);
}

/**
 * Total rows in a table (0 when the table does not exist). Used to report the
 * table's true chunk count after a job — an incremental sync's per-job write
 * count would otherwise masquerade as the total.
 */
export async function countTableRows(table: string): Promise<number> {
  const conn = getDB();
  const names = await conn.tableNames();
  if (!names.includes(table)) return 0;
  const t = await conn.openTable(table);
  return await t.countRows();
}

// ------------------------------------------------ table stats / compact (O3)

/** One index on a table — a structural subset of LanceDB's `IndexConfig` plus
 * the cheap native per-index coverage stats (rows indexed / not yet indexed).
 * LanceDB tracks no "built at" for indices, so stats report presence and
 * coverage only — nothing invented. */
export interface TableIndexStat {
  /** Native index name (unique per index; two indices may cover the same column). */
  name?: string | undefined;
  /** The column(s) the index covers (currently always one: `vector`, `content`, ...). */
  columns: string[];
  /** The native index-type string (e.g. `IVF_PQ`, `FTS`). */
  indexType: string;
  /** Rows the index covers — absent when the native per-index stats are unavailable. */
  indexedRows?: number | undefined;
  /** Rows not yet covered (an `optimize`/reindex would add them) — absent when unknown. */
  unindexedRows?: number | undefined;
  /** Native indexes covering this column set (>1 = duplicate); absent = 1. */
  count?: number | undefined;
  /** The native index names behind this row (duplicates included). */
  indexNames?: string[] | undefined;
}

/** Native table statistics with honest unknowns: every field that could not be
 * read stays `null` and gets one human line in `unknowns`. */
export interface TableStatsReport {
  numRows: number | null;
  /** Total fragments (data files) of the table. */
  numFragments: number | null;
  /** Uncompacted fragments — the signal that `compact` would merge something. */
  numSmallFragments: number | null;
  indices: TableIndexStat[];
  /** What could not be read, one line each (never thrown away silently). */
  unknowns: string[];
}

/** Formats an unknown read failure as one short honest line. */
function readUnknown(what: string, err: unknown): string {
  return `${what} unavailable: ${err instanceof Error ? err.message : String(err)}`;
}

/**
 * Native read-only statistics of one table (proposal O3): row count, fragment
 * counts (the compaction signal), and ANN/FTS index presence + coverage. All
 * reads go through the daemon's own LanceDB connection; nothing is written.
 *
 * @returns null when the table does not exist (an honest "absent", not zeros).
 */
export async function tableStats(table: string): Promise<TableStatsReport | null> {
  const conn = getDB();
  const names = await conn.tableNames();
  if (!names.includes(table)) return null;
  const t = await conn.openTable(table);

  const report: TableStatsReport = {
    numRows: null,
    numFragments: null,
    numSmallFragments: null,
    indices: [],
    unknowns: [],
  };

  try {
    const s = await t.stats();
    report.numRows = s.numRows;
    report.numFragments = s.fragmentStats.numFragments;
    report.numSmallFragments = s.fragmentStats.numSmallFragments;
  } catch (err) {
    report.unknowns.push(readUnknown("table stats", err));
  }

  try {
    const indices = await t.listIndices();
    // LanceDB may hold several native indexes over the SAME column (observed
    // live: two `vector` indexes). They are one logical row: group by the
    // column set, keep the BEST coverage, and expose the multiplicity as
    // `count`/`indexNames` — never print the same line twice, never drop one.
    const byColumns = new Map<string, TableIndexStat>();
    for (const ix of indices) {
      const columns = [...ix.columns];
      const key = [...columns].sort().join("+");
      let stat = byColumns.get(key);
      if (!stat) {
        stat = { name: ix.name, columns, indexType: ix.indexType, count: 1, indexNames: [ix.name] };
        byColumns.set(key, stat);
      } else {
        stat.count = (stat.count ?? 1) + 1;
        stat.indexNames = [...(stat.indexNames ?? []), ix.name];
      }
      try {
        const is = await t.indexStats(ix.name);
        if (is && typeof is.numIndexedRows === "number") {
          const indexed = is.numIndexedRows;
          const unindexed = typeof is.numUnindexedRows === "number" ? is.numUnindexedRows : undefined;
          if (stat.indexedRows === undefined || indexed > stat.indexedRows) {
            stat.indexedRows = indexed;
            if (unindexed !== undefined) stat.unindexedRows = unindexed;
          }
        }
      } catch (err) {
        report.unknowns.push(readUnknown(`index stats for '${ix.name}'`, err));
      }
    }
    report.indices = [...byColumns.values()];
  } catch (err) {
    report.unknowns.push(readUnknown("index list", err));
  }

  return report;
}

/** One column's index coverage (metadata only — no row scan). */
export interface IndexCoverageColumn {
  column: string;
  indexedRows: number;
  unindexedRows: number;
  /** Number of native indices covering this column ( >1 = duplicate index). */
  indexCount: number;
  indexNames: string[];
}

/** Whole-table coverage snapshot used by auto-maintenance and doctor/stats. */
export interface IndexCoverageReport {
  rows: number;
  /** Small-fragment count (compaction signal); null when table stats were unavailable. */
  smallFragments: number | null;
  columns: IndexCoverageColumn[];
  /** Worst uncovered share across existing indices (0..1); 0 = fully covered. */
  gapRatio: number;
  /** Columns whose `indexStats` was unavailable — never used to trigger maintenance. */
  unknownColumns: string[];
  /** Columns carrying more than one native index (hygiene warning, not a coverage trigger). */
  duplicates: IndexCoverageColumn[];
}

/**
 * Coverage snapshot for auto-maintenance and doctor/stats warnings. LanceDB
 * appends new rows to an existing index only through `optimize()`; without a
 * periodic optimize an incrementally-synced table keeps its FTS/ANN indexes on
 * the rows present when they were built (a measured install: `llm-lab` BM25 at
 * 0/41,574 rows while "hybrid" search ran vector-only).
 *
 * `gapRatio` is the worst uncovered share across the existing indices, with
 * duplicate indices on one column folded to their BEST coverage (never summed —
 * summing would double-count rows and understate the gap). Unknown
 * `indexStats` never contributes a ratio.
 */
export async function indexCoverage(table: string): Promise<IndexCoverageReport | null> {
  const conn = getDB();
  const names = await conn.tableNames();
  if (!names.includes(table)) return null;
  const t = await conn.openTable(table);

  const rows = await t.countRows();
  const report: IndexCoverageReport = {
    rows,
    smallFragments: null,
    columns: [],
    gapRatio: 0,
    unknownColumns: [],
    duplicates: [],
  };

  try {
    const s = await t.stats();
    report.smallFragments = s.fragmentStats.numSmallFragments;
  } catch {
    // Coverage decisions still work without the fragment count.
  }

  let indices: { name: string; columns: string[] }[];
  try {
    indices = await t.listIndices();
  } catch {
    return report;
  }

  const byColumn = new Map<string, { names: string[]; indexed: number; unknown: boolean }>();
  for (const ix of indices) {
    const key = [...ix.columns].sort().join("+");
    let entry = byColumn.get(key);
    if (!entry) {
      entry = { names: [], indexed: 0, unknown: false };
      byColumn.set(key, entry);
    }
    entry.names.push(ix.name);
    try {
      const st = await t.indexStats(ix.name);
      if (st && typeof st.numIndexedRows === "number") {
        // Duplicates: best coverage wins, never a sum.
        entry.indexed = Math.max(entry.indexed, st.numIndexedRows);
      } else {
        entry.unknown = true;
      }
    } catch {
      entry.unknown = true;
    }
  }

  for (const [column, entry] of byColumn) {
    if (entry.unknown) {
      report.unknownColumns.push(column);
      continue;
    }
    const unindexedRows = Math.max(0, rows - entry.indexed);
    const col: IndexCoverageColumn = {
      column,
      indexedRows: entry.indexed,
      unindexedRows,
      indexCount: entry.names.length,
      indexNames: [...entry.names],
    };
    report.columns.push(col);
    if (entry.names.length > 1) report.duplicates.push(col);
    if (rows > 0) report.gapRatio = Math.max(report.gapRatio, unindexedRows / rows);
  }
  return report;
}

/**
 * True when EVERY existing index on `column` reports zero indexed rows while
 * the table has data — the pathological "index built against an emptied table"
 * case that `optimize()` handles poorly but `createIndex(..., { replace: true })`
 * repairs deterministically. Unknown stats / a healthy duplicate → false.
 */
async function indexColumnIsDead(
  t: Table,
  indices: { name: string; columns: string[] }[],
  column: string,
  rows: number,
): Promise<boolean> {
  if (rows === 0) return false;
  const matches = indices.filter((ix) => ix.columns.includes(column));
  if (matches.length === 0) return false;
  for (const ix of matches) {
    try {
      const st = await t.indexStats(ix.name);
      if (!st || typeof st.numIndexedRows !== "number") return false;
      if (st.numIndexedRows > 0) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** Native `optimize` result (structural copy of LanceDB's `OptimizeStats` —
 * the public API must not leak vendor types). */
export interface CompactResult {
  /** The table that was optimized. */
  table: string;
  compaction: {
    /** Fragments removed / added by the merge. */
    fragmentsRemoved: number;
    fragmentsAdded: number;
    filesRemoved: number;
    filesAdded: number;
  };
  /** Old-version cleanup (`VACUUM` semantics). */
  prune: {
    bytesRemoved: number;
    oldVersionsRemoved: number;
  };
  /**
   * Native indexes dropped before `optimize()` and rebuilt fresh afterwards.
   * Optional on the wire so older fixtures/payloads without it stay valid;
   * `compactTable` always fills it in (empty array when the table had none).
   */
  indexes?: {
    rebuilt: string[];
  };
}

/** Single-column native index spec captured before an `optimize()` rebuild. */
interface RebuildableIndexSpec {
  column: string;
  indexType: string;
}

/** Native index types `compactTable` knows how to recreate. */
function isRebuildableIndexType(indexType: string): boolean {
  return /fts|inverted|ivf|hnsw|flat|vector/i.test(indexType);
}

/**
 * Recreates one native index with the same config the project's own builders
 * use (`rebuildIndexConfig` — FTS/BM25 legs, including the `symbolName`
 * n-gram tokenizer; vector columns use LanceDB's default ANN config).
 */
async function recreateNativeIndex(t: Table, spec: RebuildableIndexSpec): Promise<void> {
  const config = rebuildIndexConfig(spec.column, spec.indexType);
  await t.createIndex(
    spec.column,
    config ? { config, waitTimeoutSeconds: 300 } : { waitTimeoutSeconds: 300 },
  );
}

/** Best-effort rebuild of the given specs; returns one error string per failure. */
async function recreateNativeIndexes(
  t: Table,
  specs: RebuildableIndexSpec[],
): Promise<string[]> {
  const errors: string[] = [];
  for (const spec of specs) {
    try {
      await recreateNativeIndex(t, spec);
    } catch (err) {
      errors.push(`'${spec.column}': ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return errors;
}

/**
 * Compacts a table with LanceDB's NATIVE `optimize` (proposal O3): merges
 * small fragments, prunes old dataset versions and rebuilds the native
 * indexes fresh — `VACUUM` semantics, never a hand-rolled rewriter. Runs inside
 * the per-table write lock, exactly like every other table write, so a
 * compaction cannot interleave with an index job's writes.
 *
 * Native indexes are DROPPED before `optimize()` and recreated afterwards.
 * LanceDB 0.30.0's incremental index maintenance inside `optimize()` is broken
 * in two ways this sidesteps deterministically:
 *   - FTS: `lance-index 7.0.0`'s `TokenSet::remap` shifts token ids when a
 *     deletion empties posting lists but leaves `next_id` stale; the next merge
 *     of index partitions (`merge_from`) indexes past `posting_lists` and the
 *     native worker panics — "Panic in async function" after a delete+append
 *     sync (hit on a 65k-chunk table, 2026-12-16).
 *   - ANN: `optimize()` over an appended vector index leaves duplicate manifest
 *     entries for the same native index (`vector_idx` listed twice).
 * Rebuilding from the rows after compaction is bounded (seconds on large tables)
 * and leaves exactly one fully-covered index per column. If `optimize()` throws
 * after the drop, the dropped indexes are restored before the error propagates.
 *
 * `cleanupOlderThan` overrides LanceDB's default 7-day version-retention
 * window; pass `new Date()` to keep only the current version (the explicit
 * space-reclaim lever for tables whose per-file commits accumulated hundreds
 * of thousands of manifests). Omitted = native default (7 days).
 *
 * On an already-compact table the optimize stats are zero, which the callers
 * report as "nothing to do" rather than an error (indexes are still rebuilt
 * only when they existed before).
 */
export async function compactTable(
  table: string,
  opts: { cleanupOlderThan?: Date } = {},
): Promise<CompactResult> {
  return await lockTable(table, async () => {
    const conn = getDB();
    const names = await conn.tableNames();
    if (!names.includes(table)) {
      throw new Error(`Table '${table}' does not exist on disk — index the project first.`);
    }
    const t = await conn.openTable(table);

    // Snapshot the rebuildable single-column native indexes. Duplicate manifest
    // entries (same name) collapse to one spec; names are a Set so a shared
    // native name is dropped once. Composite/unknown index types are left for
    // optimize() itself (Repodex never creates them).
    const before = await t.listIndices();
    const specs: RebuildableIndexSpec[] = [];
    const specByName = new Map<string, RebuildableIndexSpec>();
    const seenSpecKeys = new Set<string>();
    for (const ix of before) {
      if (ix.columns.length !== 1 || !isRebuildableIndexType(ix.indexType)) continue;
      const column = ix.columns[0];
      if (column === undefined) continue;
      const spec: RebuildableIndexSpec = { column, indexType: ix.indexType };
      const key = `${column}\u0000${ix.indexType}`;
      if (!seenSpecKeys.has(key)) {
        seenSpecKeys.add(key);
        specs.push(spec);
      }
      if (!specByName.has(ix.name)) specByName.set(ix.name, spec);
    }

    const dropped: RebuildableIndexSpec[] = [];
    let s;
    try {
      for (const name of specByName.keys()) {
        await t.dropIndex(name);
        const spec = specByName.get(name);
        if (spec) dropped.push(spec);
      }
      s = opts.cleanupOlderThan
        ? await t.optimize({ cleanupOlderThan: opts.cleanupOlderThan })
        : await t.optimize();
    } catch (err) {
      const restoreErrors = await recreateNativeIndexes(t, dropped);
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(
        restoreErrors.length > 0
          ? `${message}; restoring dropped native index(es) also failed: ${restoreErrors.join("; ")}`
          : message,
      );
    }

    const rebuildErrors = await recreateNativeIndexes(t, specs);
    if (rebuildErrors.length > 0) {
      throw new Error(
        `table '${table}' was optimized, but rebuilding native index(es) failed: ${rebuildErrors.join("; ")}`,
      );
    }

    return {
      table,
      compaction: {
        fragmentsRemoved: s.compaction.fragmentsRemoved,
        fragmentsAdded: s.compaction.fragmentsAdded,
        filesRemoved: s.compaction.filesRemoved,
        filesAdded: s.compaction.filesAdded,
      },
      prune: {
        bytesRemoved: s.prune.bytesRemoved,
        oldVersionsRemoved: s.prune.oldVersionsRemoved,
      },
      indexes: {
        rebuilt: specs.map((spec) => spec.column),
      },
    };
  });
}

/** One native index removed by `dropRedundantIndexes`. */
export interface DroppedDuplicateIndex {
  name: string;
  indexType: string;
  columns: string[];
  /** Rows the dropped index covered (null when its native stats were unavailable). */
  indexedRows: number | null;
}

/** One redundant (column set, index type) group acted on by `dropRedundantIndexes`. */
export interface DedupedIndexGroup {
  columns: string[];
  indexType: string;
  /** `drop` = extras removed; `rebuild` = one clean index recreated. */
  action: DuplicateIndexAction;
  /** The native index kept as-is (`drop`) or rebuilt (`rebuild`). */
  kept: string;
  dropped: DroppedDuplicateIndex[];
  /** Rebuild failure — reported honestly, never hidden. */
  error?: string;
}

/** Result of the duplicate-native-index cleanup for one table. */
export interface DuplicateIndexFixReport {
  table: string;
  groups: DedupedIndexGroup[];
  /** `dropIndex` failures — reported honestly, never hidden. */
  failed: { name: string; error: string }[];
  /** Whole-table read/inspection failure (the table could not be opened). */
  error?: string;
}

/**
 * The native index config a rebuild uses — mirrors what the project's own
 * builders create (`ensureVectorIndex` → default IVF_PQ; `ensureFtsIndex` →
 * default FTS, except the `symbolName` n-gram leg, whose tokenizer must never
 * be downgraded to the default).
 */
function rebuildIndexConfig(column: string, indexType: string): lancedb.Index | undefined {
  if (!/fts|inverted/i.test(indexType)) return undefined;
  if (column === "symbolName") {
    return lancedb.Index.fts({
      baseTokenizer: "ngram",
      ngramMinLength: SYMBOL_NGRAM_SIZE,
      ngramMaxLength: SYMBOL_NGRAM_SIZE,
      lowercase: true,
    });
  }
  return lancedb.Index.fts();
}

/**
 * Drops redundant native indexes of one table (2.10.1, `cidx doctor --fix`):
 * a LanceDB table may carry several native indexes over the same column set
 * (legacy data — modern LanceDB dedupes on create). The kept index is the
 * best-covered one, so search quality never regresses; indexes of a different
 * type on the same column are left alone (they serve different search legs).
 *
 * Runs inside the per-table write lock like every other table write, so a drop
 * cannot interleave with an index job's write. Read-only when there is nothing
 * redundant.
 */
export async function dropRedundantIndexes(table: string): Promise<DuplicateIndexFixReport> {
  return await lockTable(table, async () => {
    const conn = getDB();
    const names = await conn.tableNames();
    if (!names.includes(table)) {
      throw new Error(`Table '${table}' does not exist on disk — index the project first.`);
    }
    const t = await conn.openTable(table);
    const indices = await t.listIndices();

    // Coverage per native index — the keeper is chosen from these. An
    // unreadable stat stays null (never trusted as "0 rows").
    const coverage = new Map<string, number | null>();
    for (const ix of indices) {
      try {
        const st = await t.indexStats(ix.name);
        coverage.set(ix.name, st && typeof st.numIndexedRows === "number" ? st.numIndexedRows : null);
      } catch {
        coverage.set(ix.name, null);
      }
    }

    const plans = planDuplicateIndexDrops(
      indices.map((ix) => ({ name: ix.name, columns: [...ix.columns], indexType: ix.indexType })),
      coverage,
    );

    const groups: DedupedIndexGroup[] = [];
    const failed: { name: string; error: string }[] = [];
    for (const plan of plans) {
      if (plan.action === "rebuild") {
        // The duplicate entries share ONE native name — `dropIndex(name)` would
        // remove the only physical index. Drop and recreate once instead, with
        // the same config the project's own builders use.
        const column = plan.columns[0];
        if (plan.columns.length !== 1 || column === undefined) {
          groups.push({
            columns: plan.columns,
            indexType: plan.indexType,
            action: "rebuild",
            kept: plan.keep,
            dropped: [],
            error: "multi-column duplicate indexes cannot be rebuilt automatically — reindex the project",
          });
          continue;
        }
        try {
          // A manifest duplicate may already be gone (a previous run) — the
          // rebuild must still produce exactly one index.
          try {
            await t.dropIndex(plan.keep);
          } catch {
            // Absent already — fine; createIndex below re-establishes it.
          }
          const config = rebuildIndexConfig(column, plan.indexType);
          await t.createIndex(
            column,
            config
              ? { config, replace: true, waitTimeoutSeconds: 300 }
              : { replace: true, waitTimeoutSeconds: 300 },
          );
          const after = await t.listIndices();
          const onColumn = after.filter((ix) => ix.columns.includes(column));
          groups.push({
            columns: plan.columns,
            indexType: plan.indexType,
            action: "rebuild",
            kept: plan.keep,
            dropped: [],
            ...(onColumn.length === 1
              ? {}
              : { error: `rebuild left ${onColumn.length} native indexes on '${column}' — reindex the project` }),
          });
        } catch (err) {
          groups.push({
            columns: plan.columns,
            indexType: plan.indexType,
            action: "rebuild",
            kept: plan.keep,
            dropped: [],
            error: err instanceof Error ? err.message : String(err),
          });
        }
        continue;
      }

      const dropped: DroppedDuplicateIndex[] = [];
      for (const name of plan.drop) {
        try {
          await t.dropIndex(name);
          dropped.push({
            name,
            indexType: plan.indexType,
            columns: plan.columns,
            indexedRows: coverage.get(name) ?? null,
          });
        } catch (err) {
          failed.push({ name, error: err instanceof Error ? err.message : String(err) });
        }
      }
      groups.push({
        columns: plan.columns,
        indexType: plan.indexType,
        action: "drop",
        kept: plan.keep,
        dropped,
      });
    }
    return { table, groups, failed };
  });
}

/**
 * If the table exceeds `minRows` rows and does not yet have a vector index,
 * builds an ANN index on the given vector column (default `vector`; pass
 * `doc_vector` for the docstring leg — skipped when the column is absent,
 * i.e. legacy tables). On small tables, brute-force is already fast enough,
 * so no index is built (training cost + memory).
 *
 * `waitTimeoutSeconds` makes the build synchronous (the explicit
 * `cidx doctor --fix` path wants the index to exist when it reports success);
 * omitted, LanceDB starts the build and returns (the index-job behavior).
 *
 * @returns true if an index was built.
 */
export async function ensureVectorIndex(
  table: string,
  minRows: number,
  column = "vector",
  waitTimeoutSeconds?: number,
): Promise<boolean> {
  const conn = getDB();
  const names = await conn.tableNames();
  if (!names.includes(table)) return false;
  const t = await conn.openTable(table);

  if (!(await tableColumns(table)).has(column)) return false;

  const rows = await t.countRows();
  if (rows < minRows) return false;

  const wait = waitTimeoutSeconds !== undefined ? { waitTimeoutSeconds } : {};

  const existing = await t.listIndices();
  const hasVectorIndex = existing.some((ix) => ix.columns.includes(column));
  if (hasVectorIndex) {
    // A completely dead index (0 indexed rows while the table has data — an
    // index built before a full table rewrite) is rebuilt deterministically;
    // PARTIAL coverage is the job's auto-maintenance path (`optimize()` adds
    // new rows to an existing index).
    if (await indexColumnIsDead(t, existing, column, rows)) {
      await t.createIndex(column, { replace: true, ...wait });
      console.error(`[db] rebuilt dead vector index on '${column}' for '${table}'.`);
      return true;
    }
    return false;
  }

  await t.createIndex(column, wait);
  return true;
}

/**
 * True when an FTS/inverted index covers `column` (structural subset of
 * LanceDB's `IndexConfig`). Shared by `ensureFtsIndex` (build guard) and
 * `searchSymbolFuzzy` (the S2 leg's table gate).
 */
function hasFtsOnColumn(
  indices: { columns: string[]; indexType: string }[],
  column: string,
): boolean {
  return indices.some((ix) => ix.columns.includes(column) && /fts|inverted/i.test(ix.indexType));
}

/**
 * Builds full-text (BM25) indexes on the `content` column, on `doc` when the
 * table has the docstring column, on `id_terms` when the table has the
 * identifier-terms column, and on `symbolName` with an n-gram (trigram)
 * tokenizer for the fuzzy `find_symbol` fallback (each if absent). Required
 * for the BM25 legs of hybrid search. The optional legs have their own
 * try/catch — a failure warns and never fails the index. Skipped if the table
 * is empty.
 *
 * @returns the number of indexes built.
 */
export async function ensureFtsIndex(table: string): Promise<number> {
  const conn = getDB();
  const names = await conn.tableNames();
  if (!names.includes(table)) return 0;
  const t = await conn.openTable(table);

  const rows = await t.countRows();
  if (rows === 0) return 0;

  const existing = await t.listIndices();
  const hasFtsOn = (col: string) => hasFtsOnColumn(existing, col);
  const cols = await tableColumns(table);

  let built = 0;
  /** Build the index if missing; rebuild it with `replace` if it is completely dead. */
  const ensureLeg = async (col: string, config: lancedb.Index, optional: boolean): Promise<void> => {
    const missing = !hasFtsOn(col);
    const dead = missing ? false : await indexColumnIsDead(t, existing, col, rows);
    if (!missing && !dead) return;
    try {
      await t.createIndex(col, dead ? { config, replace: true } : { config });
      built++;
      if (dead) console.error(`[db] rebuilt dead FTS index on '${col}' for '${table}'.`);
    } catch (err) {
      if (!optional) throw err;
      // Never fail the whole job over an optional leg.
      console.error(`[db] failed to build FTS index on '${col}' for '${table}':`, err);
    }
  };

  await ensureLeg("content", lancedb.Index.fts(), false);
  // The doc column duplicates docstring text only; BM25 over it gives the text
  // leg of the docstring search. Legacy tables without the column are skipped.
  if (cols.has("doc")) await ensureLeg("doc", lancedb.Index.fts(), true);
  // The identifier-terms column holds compound identifiers split into subparts;
  // BM25 over it is the natural-language → identifier leg (no vectors involved).
  // Legacy tables without the column are skipped.
  if (cols.has("id_terms")) await ensureLeg("id_terms", lancedb.Index.fts(), true);
  // The symbol leg (S2): `symbolName` indexed as character trigrams — the
  // fallback tier of `find_symbol`, a pure BM25 match with no embedding
  // model. Tables from before S2 simply have no such index and are skipped
  // here; their NEXT index job (not only a full reindex) builds it.
  if (cols.has("symbolName")) {
    await ensureLeg(
      "symbolName",
      lancedb.Index.fts({
        baseTokenizer: "ngram",
        ngramMinLength: SYMBOL_NGRAM_SIZE,
        ngramMaxLength: SYMBOL_NGRAM_SIZE,
        lowercase: true,
      }),
      true,
    );
  }
  return built;
}

export async function listTables(): Promise<string[]> {
  return getDB().tableNames();
}
