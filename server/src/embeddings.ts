import { ApiError as GeminiApiError, GoogleGenAI } from "@google/genai";

// Which embedding backend to use. Ollama (local, free) for development,
// Gemini for production. Switching re-indexes all documents on next start.
type Provider = "ollama" | "gemini";

const PROVIDER = (process.env.EMBEDDING_PROVIDER ?? "ollama") as Provider;
if (PROVIDER !== "ollama" && PROVIDER !== "gemini") {
  throw new Error(`EMBEDDING_PROVIDER must be "ollama" or "gemini", got "${PROVIDER}"`);
}

const DEFAULT_MODEL: Record<Provider, string> = { ollama: "bge-m3", gemini: "gemini-embedding-2" };
const MODEL = process.env.EMBEDDING_MODEL ?? DEFAULT_MODEL[PROVIDER];

// Must match the model's output size (bge-m3 = 1024). Gemini truncates to this size.
// pgvector's HNSW index supports at most 2000 dimensions.
export const EMBEDDING_DIMENSIONS = Number(process.env.EMBEDDING_DIMENSIONS ?? 1024);
if (!Number.isInteger(EMBEDDING_DIMENSIONS) || EMBEDDING_DIMENSIONS < 1 || EMBEDDING_DIMENSIONS > 2000) {
  throw new Error(`EMBEDDING_DIMENSIONS must be an integer from 1 to 2000, got "${process.env.EMBEDDING_DIMENSIONS}"`);
}

// Identifies the vector space stored in the DB; a change means re-embedding everything.
export const EMBEDDING_ID = `${PROVIDER}:${MODEL}:${EMBEDDING_DIMENSIONS}`;

// Chunks sent per request. Local models are slower per call, so smaller batches.
export const EMBEDDING_BATCH_SIZE = PROVIDER === "ollama" ? 16 : 50;

export class EmbeddingError extends Error {
  constructor(
    message: string,
    // Rate limits, server errors and network failures are worth retrying.
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
  }
}

type Kind = "document" | "query";

// ---- Ollama -------------------------------------------------------------

const OLLAMA_URL = (process.env.OLLAMA_URL ?? "http://localhost:11434").replace(/\/$/, "");

async function embedOllama(texts: string[]): Promise<number[][]> {
  let res: Response;
  try {
    res = await fetch(`${OLLAMA_URL}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: MODEL, input: texts }),
    });
  } catch {
    throw new EmbeddingError(`Ollama is not reachable at ${OLLAMA_URL}`, true);
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new EmbeddingError(`Ollama returned ${res.status}: ${detail}`, res.status === 429 || res.status >= 500, res.status);
  }
  const data = (await res.json()) as { embeddings?: number[][] };
  return data.embeddings ?? [];
}

// ---- Gemini -------------------------------------------------------------

let gemini: GoogleGenAI | undefined;

// gemini-embedding-2 has no task_type field; the task goes in the text instead.
const geminiDocument = (title: string, text: string) => `title: ${title} | text: ${text}`;
const geminiQuery = (text: string) => `task: question answering | query: ${text}`;

async function embedGemini(texts: string[]): Promise<number[][]> {
  gemini ??= new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  try {
    const response = await gemini.models.embedContent({
      model: MODEL,
      // One Content per text, otherwise the model returns a single combined vector.
      contents: texts.map((text) => ({ parts: [{ text }] })),
      config: { outputDimensionality: EMBEDDING_DIMENSIONS },
    });
    return response.embeddings?.map((e) => e.values ?? []) ?? [];
  } catch (error) {
    if (error instanceof GeminiApiError) {
      throw new EmbeddingError(`Gemini returned ${error.status}: ${error.message}`, error.status === 429 || error.status >= 500, error.status);
    }
    throw new EmbeddingError(`Gemini request failed: ${error instanceof Error ? error.message : error}`, true);
  }
}

// ---- Public API ---------------------------------------------------------

async function embed(texts: string[], kind: Kind, title = ""): Promise<number[][]> {
  const vectors =
    PROVIDER === "ollama"
      ? await embedOllama(texts)
      : await embedGemini(texts.map((t) => (kind === "query" ? geminiQuery(t) : geminiDocument(title, t))));

  if (vectors.length !== texts.length) {
    throw new EmbeddingError(`${EMBEDDING_ID} returned ${vectors.length} vectors for ${texts.length} inputs`, false);
  }
  const wrongSize = vectors.find((v) => v.length !== EMBEDDING_DIMENSIONS);
  if (wrongSize) {
    throw new EmbeddingError(
      `${MODEL} returns ${wrongSize.length}-dimension vectors but EMBEDDING_DIMENSIONS is ${EMBEDDING_DIMENSIONS}`,
      false,
    );
  }
  return vectors;
}

export function embedDocumentChunks(title: string, chunks: string[]): Promise<number[][]> {
  return embed(chunks, "document", title);
}

export async function embedQuery(question: string): Promise<number[]> {
  const [vector] = await embed([question], "query");
  return vector!;
}
