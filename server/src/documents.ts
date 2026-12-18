import path from "node:path";
import mammoth from "mammoth";
import { extractText as extractPdfText } from "unpdf";
import * as XLSX from "xlsx";
import { chunkText } from "./chunking.js";
import { pool, toVectorLiteral } from "./db.js";
import { EMBEDDING_BATCH_SIZE, embedDocumentChunks, embedQuery } from "./embeddings.js";

export type DocumentSummary = {
  id: string;
  name: string;
  uploadedAt: Date;
};

export type RetrievedChunk = {
  documentName: string;
  chunkIndex: number;
  content: string;
  distance: number;
};

export const ALLOWED_EXTENSIONS = [".md", ".txt", ".docx", ".pdf", ".xlsx"];

export function isAllowedFile(filename: string): boolean {
  return ALLOWED_EXTENSIONS.includes(path.extname(filename).toLowerCase());
}

async function extractText(filename: string, buffer: Buffer): Promise<string> {
  switch (path.extname(filename).toLowerCase()) {
    case ".docx": {
      const result = await mammoth.extractRawText({ buffer });
      return result.value;
    }
    case ".pdf": {
      // Text-based PDFs only; scanned (image-only) PDFs come back empty.
      const { text } = await extractPdfText(new Uint8Array(buffer), { mergePages: true });
      return text;
    }
    case ".xlsx": {
      // One CSV block per sheet, so Claude can see rows and columns.
      const workbook = XLSX.read(buffer, { type: "buffer" });
      return workbook.SheetNames.map(
        (name) => `## Sheet: ${name}\n${XLSX.utils.sheet_to_csv(workbook.Sheets[name]!)}`,
      ).join("\n\n");
    }
    default:
      return buffer.toString("utf-8");
  }
}

const SUMMARY_COLUMNS = `id, name, uploaded_at AS "uploadedAt"`;

export async function addDocument(filename: string, buffer: Buffer): Promise<DocumentSummary> {
  const text = (await extractText(filename, buffer)).trim();
  if (!text) throw new Error(`${filename} has no readable text`);
  const chunks = chunkText(text);

  // Save the text chunks first (no embeddings yet), so progress survives a crash.
  const client = await pool.connect();
  let doc: DocumentSummary;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<DocumentSummary>(
      `INSERT INTO documents (name) VALUES ($1) RETURNING ${SUMMARY_COLUMNS}`,
      [filename],
    );
    doc = rows[0]!;
    await client.query(
      `INSERT INTO chunks (document_id, chunk_index, content)
       SELECT $1, i - 1, content FROM unnest($2::text[]) WITH ORDINALITY AS t(content, i)`,
      [doc.id, chunks],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  try {
    await embedPendingChunks(doc.id, filename);
  } catch (error) {
    // A failed upload shouldn't leave a half-indexed document behind.
    await removeDocument(doc.id);
    throw error;
  }
  return doc;
}

// Embeds a document's chunks that have no embedding yet, one batch at a time.
// Each batch is saved as it finishes, so a restart picks up where it stopped.
async function embedPendingChunks(documentId: string, filename: string): Promise<void> {
  for (;;) {
    const { rows } = await pool.query<{ id: string; content: string }>(
      `SELECT id, content FROM chunks
       WHERE document_id = $1 AND embedding IS NULL
       ORDER BY chunk_index
       LIMIT $2`,
      [documentId, EMBEDDING_BATCH_SIZE],
    );
    if (rows.length === 0) return;

    const vectors = await embedDocumentChunks(filename, rows.map((r) => r.content));
    await pool.query(
      `UPDATE chunks c SET embedding = v.embedding::vector
       FROM unnest($1::bigint[], $2::text[]) AS v(id, embedding)
       WHERE c.id = v.id`,
      [rows.map((r) => r.id), vectors.map(toVectorLiteral)],
    );
  }
}

// Finishes documents whose indexing was cut off by a crash or restart.
export async function resumeIncompleteDocuments(): Promise<void> {
  const { rows } = await pool.query<{ id: string; name: string }>(
    `SELECT DISTINCT d.id, d.name, d.uploaded_at FROM documents d
     JOIN chunks c ON c.document_id = d.id
     WHERE c.embedding IS NULL
     ORDER BY d.uploaded_at`,
  );
  for (const doc of rows) {
    console.log(`Resuming indexing of ${doc.name}`);
    try {
      await embedPendingChunks(doc.id, doc.name);
      console.log(`Finished indexing ${doc.name}`);
    } catch (error) {
      // Left as is; the next restart tries again.
      console.error(`Could not resume indexing of ${doc.name}:`, error instanceof Error ? error.message : error);
    }
  }
}

export async function listDocuments(): Promise<DocumentSummary[]> {
  const { rows } = await pool.query<DocumentSummary>(
    `SELECT ${SUMMARY_COLUMNS} FROM documents ORDER BY uploaded_at`,
  );
  return rows;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function removeDocument(id: string): Promise<boolean> {
  if (!UUID_RE.test(id)) return false;
  // Chunks are removed by ON DELETE CASCADE.
  const { rowCount } = await pool.query("DELETE FROM documents WHERE id = $1", [id]);
  return rowCount === 1;
}

// Returns the chunks closest in meaning to the question (smallest cosine distance).
export async function searchChunks(question: string, limit = 5): Promise<RetrievedChunk[]> {
  const vector = await embedQuery(question);
  const { rows } = await pool.query<RetrievedChunk>(
    `SELECT d.name AS "documentName", c.chunk_index AS "chunkIndex", c.content, c.embedding <=> $1 AS distance
     FROM chunks c JOIN documents d ON d.id = c.document_id
     WHERE c.embedding IS NOT NULL
     ORDER BY c.embedding <=> $1
     LIMIT $2`,
    [toVectorLiteral(vector), limit],
  );
  return rows;
}
