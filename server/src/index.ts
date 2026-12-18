import "dotenv/config";
import express from "express";
import cors from "cors";
import multer from "multer";
import Anthropic from "@anthropic-ai/sdk";
import { askClaude } from "./llm.js";
import { initDb } from "./db.js";
import { EmbeddingError } from "./embeddings.js";
import {
  ALLOWED_EXTENSIONS,
  addDocument,
  isAllowedFile,
  listDocuments,
  removeDocument,
  resumeIncompleteDocuments,
  searchChunks,
} from "./documents.js";

const app = express();
const PORT = process.env.PORT ?? 5000;

app.use(cors({ origin: process.env.CLIENT_URL ?? "http://localhost:8080" }));
app.use(express.json());

const MAX_FILE_SIZE_MB = Number(process.env.MAX_FILE_SIZE_MB ?? 20);
const MAX_FILES = 10;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE_MB * 1024 * 1024, files: MAX_FILES },
  fileFilter: (_req, file, cb) => {
    if (isAllowedFile(file.originalname)) cb(null, true);
    else cb(new Error(`Unsupported file type: ${file.originalname}. Allowed: ${ALLOWED_EXTENSIONS.join(", ")}`));
  },
});

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok" });
});

// Upload limits, so the client can reject files before sending them.
app.get("/api/config", (_req, res) => {
  res.json({ maxFileSizeMb: MAX_FILE_SIZE_MB, maxFiles: MAX_FILES, allowedExtensions: ALLOWED_EXTENSIONS });
});

app.get("/api/files", async (_req, res) => {
  res.json({ files: await listDocuments() });
});

app.post("/api/files", upload.array("files"), async (req, res) => {
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  if (files.length === 0) {
    res.status(400).json({ error: "No files uploaded" });
    return;
  }
  try {
    // One at a time, to keep embedding calls within rate limits.
    const docs = [];
    for (const f of files) docs.push(await addDocument(f.originalname, f.buffer));
    res.status(201).json({ files: docs });
  } catch (error) {
    if (error instanceof EmbeddingError) {
      console.error("Embedding error:", error.message);
      const status = error.status === 429 ? 429 : 502;
      res.status(status).json({
        error: status === 429 ? "Embedding rate limit hit, try again shortly" : "Could not index the document, try again shortly",
      });
      return;
    }
    res.status(400).json({ error: error instanceof Error ? error.message : "Could not read file" });
  }
});

app.delete("/api/files/:id", async (req, res) => {
  if (!(await removeDocument(req.params.id))) {
    res.status(404).json({ error: "File not found" });
    return;
  }
  res.status(204).end();
});

app.post("/api/chat", async (req, res) => {
  const message = req.body?.message;
  if (typeof message !== "string" || !message.trim()) {
    res.status(400).json({ error: "message is required" });
    return;
  }
  try {
    const chunks = await searchChunks(message);
    // Answers must come from the documents, so skip the model when there are none.
    if (chunks.length === 0) {
      res.json({ reply: "No documents have been uploaded yet. Upload a document and ask me about it.", sources: [] });
      return;
    }
    const { answer, sources } = await askClaude(message, chunks);
    res.json({ reply: answer, sources });
  } catch (error) {
    if (error instanceof EmbeddingError) {
      console.error("Embedding error:", error.message);
      res.status(error.status === 429 ? 429 : 502).json({ error: "Could not search documents" });
    } else if (error instanceof Anthropic.AuthenticationError) {
      console.error("Anthropic auth failed - run `ant auth login`:", error.message);
      res.status(500).json({ error: "LLM authentication failed" });
    } else if (error instanceof Anthropic.RateLimitError) {
      res.status(429).json({ error: "Rate limited, try again shortly" });
    } else if (error instanceof Anthropic.APIError) {
      console.error(`Anthropic API error ${error.status}:`, error.message);
      res.status(502).json({ error: "LLM request failed" });
    } else {
      console.error(error);
      res.status(500).json({ error: "Internal server error" });
    }
  }
});

// Upload errors (bad type, too large) come here instead of crashing the request.
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
    res.status(413).json({ error: `File is too large. The maximum size is ${MAX_FILE_SIZE_MB} MB.` });
    return;
  }
  if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_COUNT") {
    res.status(400).json({ error: `You can upload up to ${MAX_FILES} files at a time.` });
    return;
  }
  res.status(400).json({ error: err.message });
});

await initDb();
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  // Runs after startup so the server is usable while large documents finish.
  void resumeIncompleteDocuments();
});
