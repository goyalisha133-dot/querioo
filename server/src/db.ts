import pg from "pg";
import { EMBEDDING_DIMENSIONS, EMBEDDING_ID } from "./embeddings.js";

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

// Creates tables on startup; safe to run every time (IF NOT EXISTS).
export async function initDb(): Promise<void> {
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS vector;

    CREATE TABLE IF NOT EXISTS documents (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name        text NOT NULL,
      uploaded_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS chunks (
      id          bigserial PRIMARY KEY,
      document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      chunk_index int NOT NULL,
      content     text NOT NULL,
      embedding   vector(${EMBEDDING_DIMENSIONS})
    );

    -- NULL until the chunk is embedded, so indexing can resume after a restart.
    ALTER TABLE chunks ALTER COLUMN embedding DROP NOT NULL;

    CREATE TABLE IF NOT EXISTS settings (
      key   text PRIMARY KEY,
      value text NOT NULL
    );
  `);

  await checkEmbeddingModel();

  // HNSW index for fast approximate cosine-distance search.
  await pool.query(`
    CREATE INDEX IF NOT EXISTS chunks_embedding_idx
      ON chunks USING hnsw (embedding vector_cosine_ops);
  `);
}

// Vectors from different models can't be compared. When the configured model
// changes, stored vectors are cleared and every chunk is re-embedded by
// resumeIncompleteDocuments() after startup (the chunk text is kept).
async function checkEmbeddingModel(): Promise<void> {
  const { rows } = await pool.query<{ value: string }>("SELECT value FROM settings WHERE key = 'embedding_id'");
  const stored = rows[0]?.value;
  if (stored === EMBEDDING_ID) return;

  const { rows: countRows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM chunks");
  if (countRows[0]!.n > 0) {
    console.warn(
      `Embedding model changed (${stored ?? "unknown"} -> ${EMBEDDING_ID}); re-embedding ${countRows[0]!.n} chunks.`,
    );
  }

  await pool.query(`
    DROP INDEX IF EXISTS chunks_embedding_idx;
    ALTER TABLE chunks ALTER COLUMN embedding TYPE vector(${EMBEDDING_DIMENSIONS}) USING NULL;
  `);
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ('embedding_id', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [EMBEDDING_ID],
  );
}

// pgvector accepts vectors as text like '[0.1,0.2,...]'.
export const toVectorLiteral = (v: number[]): string => `[${v.join(",")}]`;
