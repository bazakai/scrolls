import { openSync, readSync, fstatSync, statSync, closeSync } from "fs";
import { basename } from "path";
import type Database from "better-sqlite3";
import { parseLine, projectFromPath, type ParsedChunk } from "./parser.js";
import { embedBatch } from "./embedder.js";

// Transcripts can outgrow the longest string Node can hold (~512MB).
const MAX_READ_BYTES = 64 * 1024 * 1024;

interface FileRow {
  byte_offset: number;
}

export interface IndexResult {
  chunksAdded: number;
  bytesRead: number;
}

function readNewLines({
  path,
  offset,
  end,
}: {
  path: string;
  offset: number;
  end: number;
}): {
  lines: string[];
  newOffset: number;
  mtime: number;
} {
  const fd = openSync(path, "r");
  try {
    const stat = fstatSync(fd);
    const mtime = Math.floor(stat.mtimeMs);

    if (stat.size < offset) {
      return { lines: [], newOffset: 0, mtime };
    }
    const unread = Math.min(stat.size, end) - offset;
    // Negative when another process has already indexed past this pass's end.
    if (unread <= 0) {
      return { lines: [], newOffset: offset, mtime };
    }

    let toRead = Math.min(unread, MAX_READ_BYTES);
    let buf: Buffer;
    let lastNewline: number;
    for (;;) {
      buf = Buffer.allocUnsafe(toRead);
      const bytesRead = readSync(fd, buf, 0, toRead, offset);
      buf = buf.subarray(0, bytesRead);
      lastNewline = buf.lastIndexOf("\n");
      if (lastNewline !== -1 || toRead === unread) break;
      toRead = Math.min(unread, toRead * 2);
    }
    if (lastNewline === -1) {
      return { lines: [], newOffset: offset, mtime };
    }

    const lines = buf
      .toString("utf8", 0, lastNewline)
      .split("\n")
      .filter((l) => l.trim().length > 0);
    const newOffset = offset + lastNewline + 1;

    return { lines, newOffset, mtime };
  } finally {
    closeSync(fd);
  }
}

function getNextSeq({
  db,
  sessionId,
}: {
  db: Database.Database;
  sessionId: string;
}): number {
  const row = db
    .prepare<
      [string],
      { max_seq: number | null }
    >("SELECT MAX(seq) as max_seq FROM chunks WHERE session_id = ?")
    .get(sessionId);
  return (row?.max_seq ?? -1) + 1;
}

function deleteChunksByFile({
  db,
  fileStem,
}: {
  db: Database.Database;
  fileStem: string;
}): void {
  // Pre-1.0 rows have source='' but their session_id matched the file name.
  const ids = db
    .prepare<[string, string], { id: number }>(
      "SELECT id FROM chunks WHERE source = ? OR (source = '' AND session_id = ?)",
    )
    .all(fileStem, fileStem)
    .map((r) => r.id);

  if (ids.length === 0) return;

  const ph = ids.map(() => "?").join(",");
  db.prepare(`DELETE FROM vec_chunks WHERE rowid IN (${ph})`).run(...ids);
  db.prepare(`DELETE FROM chunks_fts WHERE rowid IN (${ph})`).run(...ids);
  db.prepare(`DELETE FROM chunks WHERE id IN (${ph})`).run(...ids);
}

async function runIndexFile({
  db,
  path,
  end,
}: {
  db: Database.Database;
  path: string;
  end: number;
}): Promise<IndexResult> {
  const existing = db
    .prepare("SELECT byte_offset FROM files WHERE path = ?")
    .get(path) as FileRow | undefined;

  const startOffset = existing?.byte_offset ?? 0;
  const { lines, newOffset, mtime } = readNewLines({
    path,
    offset: startOffset,
    end,
  });

  // File was truncated/rotated — reset from zero
  if (newOffset === 0 && startOffset > 0) {
    deleteChunksByFile({ db, fileStem: basename(path, ".jsonl") });
    db.prepare("DELETE FROM files WHERE path = ?").run(path);
    return runIndexFile({ db, path, end });
  }

  if (lines.length === 0) {
    db.prepare(
      "INSERT OR IGNORE INTO files (path, byte_offset, mtime, last_indexed_at) VALUES (?, ?, ?, ?)",
    ).run(path, newOffset, mtime, Date.now());
    return { chunksAdded: 0, bytesRead: 0 };
  }

  const project = projectFromPath(path);
  const allChunks: ParsedChunk[] = [];
  for (const line of lines) {
    for (const chunk of parseLine(line)) {
      allChunks.push(chunk);
    }
  }

  if (allChunks.length === 0) {
    db.prepare(
      "INSERT OR REPLACE INTO files (path, byte_offset, mtime, last_indexed_at) VALUES (?, ?, ?, ?)",
    ).run(path, newOffset, mtime, Date.now());
    return { chunksAdded: 0, bytesRead: newOffset - startOffset };
  }

  const embeddings = await embedBatch(allChunks.map((c) => c.text));

  const source = basename(path, ".jsonl");
  const insertChunk = db.prepare(
    "INSERT OR IGNORE INTO chunks (uuid, session_id, project, cwd, ts, kind, text, seq, is_sidechain, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  // sqlite-vec 0.1.x: rowid auto-assigned; must match chunks.id so we re-insert with explicit rowid via SQL.
  // Only valid right after a successful chunk insert (changes === 1) — an ignored insert leaves
  // last_insert_rowid() pointing at a previous row.
  const insertVec = db.prepare(
    "INSERT INTO vec_chunks(rowid, embedding) VALUES (last_insert_rowid(), ?)",
  );
  const insertFts = db.prepare(
    "INSERT INTO chunks_fts(rowid, text) VALUES (last_insert_rowid(), ?)",
  );
  const seqCache = new Map<string, number>();

  const insertAll = db.transaction((): number => {
    // Optimistic concurrency: another writer (other process, or an interleaved call
    // that slipped past single-flight) may have advanced the offset while we were
    // embedding. Re-check inside the write transaction and bail if so — otherwise
    // we would re-insert the same range under freshly computed (higher) seqs that
    // the UNIQUE(uuid, seq) constraint cannot catch.
    const current = db
      .prepare("SELECT byte_offset FROM files WHERE path = ?")
      .get(path) as FileRow | undefined;
    if ((current?.byte_offset ?? 0) !== startOffset) return 0;

    let inserted = 0;
    for (let i = 0; i < allChunks.length; i++) {
      const chunk = allChunks[i];

      if (!seqCache.has(chunk.sessionId)) {
        seqCache.set(
          chunk.sessionId,
          getNextSeq({ db, sessionId: chunk.sessionId }),
        );
      }
      const seq = seqCache.get(chunk.sessionId)!;
      seqCache.set(chunk.sessionId, seq + 1);

      const { changes } = insertChunk.run(
        chunk.uuid,
        chunk.sessionId,
        project,
        chunk.cwd,
        chunk.ts,
        chunk.kind,
        chunk.text,
        seq,
        chunk.isSidechain ? 1 : 0,
        source,
      );

      if (changes === 1) {
        insertVec.run(embeddings[i]);
        insertFts.run(chunk.text);
        inserted++;
      }
    }

    db.prepare(
      "INSERT OR REPLACE INTO files (path, byte_offset, mtime, last_indexed_at) VALUES (?, ?, ?, ?)",
    ).run(path, newOffset, mtime, Date.now());

    return inserted;
  });

  // BEGIN IMMEDIATE: a deferred transaction would pin a read snapshot at the
  // offset re-check and fail with SQLITE_BUSY_SNAPSHOT on write upgrade whenever
  // another process (backfill CLI vs daemon) committed in between.
  const chunksAdded = insertAll.immediate();
  if (chunksAdded === 0 && allChunks.length > 0) {
    return { chunksAdded: 0, bytesRead: 0 };
  }

  return { chunksAdded, bytesRead: newOffset - startOffset };
}

async function indexToEnd(args: {
  db: Database.Database;
  path: string;
}): Promise<IndexResult> {
  // Lines appended during the pass wait for the next one, so a busy transcript
  // cannot hold up the others.
  const end = statSync(args.path).size;
  const total: IndexResult = { chunksAdded: 0, bytesRead: 0 };
  for (;;) {
    const { chunksAdded, bytesRead } = await runIndexFile({ ...args, end });
    if (bytesRead === 0) return total;
    total.chunksAdded += chunksAdded;
    total.bytesRead += bytesRead;
  }
}

const inFlight = new Map<string, Promise<IndexResult>>();

export function indexFile({
  db,
  path,
}: {
  db: Database.Database;
  path: string;
}): Promise<IndexResult> {
  // Single-flight per path: concurrent callers (ingest queue, backfill) are chained
  // so only one indexing pass per path runs at a time within this process.
  const prev = inFlight.get(path) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(() => indexToEnd({ db, path }));
  inFlight.set(path, run);
  const release = () => {
    if (inFlight.get(path) === run) inFlight.delete(path);
  };
  run.then(release, release);
  return run;
}
