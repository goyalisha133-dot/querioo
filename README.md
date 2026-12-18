# Querio

Ask your documents and get answers with cited sources.

Upload PDF, DOCX, XLSX, Markdown or text files, then ask questions in plain language. Querio answers only from the uploaded documents and links each claim to the passage it came from.

## How it works

```
Upload ─► extract text ─► split into chunks ─► embed ─► Postgres (pgvector)

Question ─► embed ─► find closest chunks ─► Claude answers with [n] citations
```

- **Client:** Next.js, React and Tailwind CSS (`client/`, port 8080)
- **Server:** Express and TypeScript (`server/`, port 5000)
- **Storage:** PostgreSQL with the pgvector extension
- **Embeddings:** Ollama for local development, Gemini for production
- **Answers:** Claude, using `@anthropic-ai/sdk`

## Prerequisites

- Node.js 20.9 or newer
- PostgreSQL with the [pgvector](https://github.com/pgvector/pgvector) extension available
- [Ollama](https://ollama.com) with an embedding model, for local development:
  ```bash
  ollama pull bge-m3
  ```
- Anthropic API access. Set `ANTHROPIC_API_KEY`, or sign in with `ant auth login`.

## Setup

```bash
npm install
npm --prefix server install
npm --prefix client install

cp server/.env.example server/.env   # then fill in DATABASE_URL
echo "NEXT_PUBLIC_API_URL=http://localhost:5000" > client/.env.local

npm run dev
```

Open http://localhost:8080. The server creates its tables on first start.

## Configuration

Server settings live in `server/.env` (see `server/.env.example`):

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `5000` | Server port |
| `CLIENT_URL` | `http://localhost:8080` | Allowed origin for CORS |
| `DATABASE_URL` | none | Postgres connection string |
| `EMBEDDING_PROVIDER` | `ollama` | `ollama` or `gemini` |
| `EMBEDDING_MODEL` | `bge-m3` / `gemini-embedding-2` | Embedding model; the default depends on the provider |
| `EMBEDDING_DIMENSIONS` | `1024` | Vector size, up to 2000. Must match the model. |
| `OLLAMA_URL` | `http://localhost:11434` | Ollama address |
| `GEMINI_API_KEY` | none | Required when the provider is `gemini` |
| `MAX_FILE_SIZE_MB` | `20` | Largest file accepted per upload |

To use Gemini in production:

```env
EMBEDDING_PROVIDER=gemini
EMBEDDING_MODEL=gemini-embedding-2
EMBEDDING_DIMENSIONS=1024
GEMINI_API_KEY=your-key
```

Changing the provider, model or dimensions re-embeds every stored document on the next start. The text is kept, so nothing needs to be uploaded again.

## Behaviour notes

- **Resumable indexing:** chunks are saved as they are embedded. If the server stops mid-upload, it finishes the document on the next start.
- **Limits:** up to 10 files per upload, each up to `MAX_FILE_SIZE_MB`. Larger files are rejected with a message.
- **Removing a document** also deletes its chunks and embeddings.

## API

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/health` | Health check |
| `GET` | `/api/config` | Upload limits and allowed file types |
| `GET` | `/api/files` | List documents |
| `POST` | `/api/files` | Upload documents (multipart field `files`) |
| `DELETE` | `/api/files/:id` | Remove a document |
| `POST` | `/api/chat` | Ask a question: `{ "message": "..." }` |
