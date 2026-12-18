"use client";

import { type ReactNode, useEffect, useRef, useState, type DragEvent, type FormEvent, type KeyboardEvent } from "react";

type Source = { id: number; documentName: string; chunkIndex: number; quotes: string[] };
type Message = { role: "user" | "assistant"; content: string; sources?: Source[]; error?: boolean };
type UploadedFile = { id: string; name: string };

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:5000";
const ACCEPT = ".md,.txt,.docx,.pdf,.xlsx";
const DEFAULT_MAX_FILE_SIZE_MB = 20;

// Rounded up, so a file just over the limit never displays as equal to it.
const formatMb = (bytes: number) => `${(Math.ceil((bytes / 1024 / 1024) * 10) / 10).toFixed(1)} MB`;

function extOf(name: string) {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot + 1).toUpperCase();
}

function Spinner() {
  return (
    <span
      aria-hidden
      className="inline-block size-3.5 shrink-0 animate-spin rounded-full border-2 border-line border-t-accent motion-reduce:animate-none"
    />
  );
}

type Cite = { msgIndex: number; sourceIds: Set<number> };

// Inline text: "**bold**" and "[1]" markers that jump to the matching source.
function Inline({ text, cite }: { text: string; cite: Cite }) {
  const { msgIndex, sourceIds } = cite;
  const parts = text.split(/(\*\*[^*]+\*\*|\[\d+\])/g);
  return (
    <>
      {parts.map((part, i) => {
        if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
          return <strong key={i} className="font-semibold">{part.slice(2, -2)}</strong>;
        }
        const match = part.match(/^\[(\d+)\]$/);
        const id = match ? Number(match[1]) : null;
        if (id === null || !sourceIds.has(id)) return <span key={i}>{part}</span>;
        return (
          <a
            key={i}
            href={`#m${msgIndex}-s${id}`}
            aria-label={`Source ${id}`}
            // Expand the collapsed sources list before the browser scrolls to the target
            onClick={() => {
              const details = document.getElementById(`m${msgIndex}-s${id}`)?.closest("details");
              if (details) details.open = true;
            }}
            className="mx-0.5 inline-grid min-w-[1.5em] place-items-center rounded bg-accent-soft px-1 align-super text-[0.7em] font-semibold leading-[1.6] text-accent no-underline hover:bg-accent hover:text-on-accent"
          >
            {id}
          </a>
        );
      })}
    </>
  );
}

// Minimal Markdown for replies: paragraphs, "-"/"*"/"1." lists, "#" or all-bold lines as subheads.
function Answer({ text, cite }: { text: string; cite: Cite }) {
  const blocks = text.trim().split(/\n\s*\n/);
  return (
    <div className="space-y-3 text-[15px] leading-7">
      {blocks.map((block, bi) => {
        const lines = block.split("\n").filter((l) => l.trim());
        const out: ReactNode[] = [];
        let list: { ordered: boolean; items: string[] } | null = null;
        const flush = () => {
          if (!list) return;
          const Tag = list.ordered ? "ol" : "ul";
          out.push(
            <Tag
              key={`l${out.length}`}
              className={`space-y-1 pl-6 ${list.ordered ? "list-decimal" : "list-disc"} marker:text-muted`}
            >
              {list.items.map((item, ii) => (
                <li key={ii} className="pl-1">
                  <Inline text={item} cite={cite} />
                </li>
              ))}
            </Tag>,
          );
          list = null;
        };
        for (const raw of lines) {
          const line = raw.trim();
          const bullet = line.match(/^[-*•]\s+(.*)$/);
          const numbered = line.match(/^\d+[.)]\s+(.*)$/);
          const heading = line.match(/^#{1,6}\s+(.*)$/) ?? line.match(/^\*\*([^*]+)\*\*:?$/);
          if (bullet || numbered) {
            const ordered = !bullet;
            if (list && list.ordered !== ordered) flush();
            list ??= { ordered, items: [] };
            list.items.push((bullet ?? numbered)![1]);
            continue;
          }
          flush();
          if (heading) {
            out.push(
              <h3 key={`h${out.length}`} className="pt-1 font-semibold">
                {heading[1]}
              </h3>,
            );
          } else {
            out.push(
              <p key={`p${out.length}`}>
                <Inline text={line} cite={cite} />
              </p>,
            );
          }
        }
        flush();
        return <div key={bi} className="space-y-2">{out}</div>;
      })}
    </div>
  );
}

export default function Chat() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [files, setFiles] = useState<UploadedFile[]>([]);
  // Names of files currently being uploaded and indexed
  const [uploadingNames, setUploadingNames] = useState<string[]>([]);
  const uploading = uploadingNames.length > 0;
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [pendingRemove, setPendingRemove] = useState<UploadedFile | null>(null);
  const [removing, setRemoving] = useState(false);
  const confirmRef = useRef<HTMLDialogElement>(null);
  // Largest upload the server accepts; loaded from the server, this is only a fallback.
  const [maxFileSizeMb, setMaxFileSizeMb] = useState(DEFAULT_MAX_FILE_SIZE_MB);

  useEffect(() => {
    fetch(`${API_URL}/api/config`)
      .then((res) => res.json())
      .then((data: { maxFileSizeMb?: number }) => {
        if (data.maxFileSizeMb) setMaxFileSizeMb(data.maxFileSizeMb);
      })
      .catch(() => {});
    fetch(`${API_URL}/api/files`)
      .then((res) => res.json())
      .then((data: { files: UploadedFile[] }) => setFiles(data.files))
      .catch(() => setUploadError("Couldn't load your documents. Check that the server is running."));
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loading]);

  async function handleUpload(selected: FileList | null) {
    if (!selected || selected.length === 0 || uploading) return;
    setUploadError(null);

    // Reject oversized files here, instead of sending megabytes the server will refuse.
    const all = Array.from(selected);
    const tooLarge = all.filter((f) => f.size > maxFileSizeMb * 1024 * 1024);
    const accepted = all.filter((f) => !tooLarge.includes(f));
    const sizeError =
      tooLarge.length > 0
        ? `${tooLarge.map((f) => `${f.name} (${formatMb(f.size)})`).join(", ")} ${
            tooLarge.length === 1 ? "is" : "are"
          } too large to upload. The maximum size is ${maxFileSizeMb} MB per file.`
        : null;
    if (accepted.length === 0) {
      setUploadError(sizeError);
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }

    setUploadingNames(accepted.map((f) => f.name));
    const form = new FormData();
    for (const file of accepted) form.append("files", file);

    try {
      const res = await fetch(`${API_URL}/api/files`, { method: "POST", body: form });
      const data: { files?: UploadedFile[]; error?: string } = await res.json();
      const uploaded = data.files;
      if (!res.ok || !uploaded) throw new Error(data.error ?? `Upload failed: ${res.status}`);
      setFiles((prev) => [...prev, ...uploaded]);
      setUploadError(sizeError);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Upload failed";
      setUploadError(sizeError ? `${sizeError} ${message}` : message);
    } finally {
      setUploadingNames([]);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  useEffect(() => {
    const dialog = confirmRef.current;
    if (!dialog) return;
    if (pendingRemove && !dialog.open) dialog.showModal();
    if (!pendingRemove && dialog.open) dialog.close();
  }, [pendingRemove]);

  async function handleRemove() {
    if (!pendingRemove) return;
    const { id } = pendingRemove;
    setRemoving(true);
    try {
      const res = await fetch(`${API_URL}/api/files/${id}`, { method: "DELETE" });
      if (res.ok || res.status === 404) setFiles((prev) => prev.filter((f) => f.id !== id));
      else setUploadError("Couldn't remove that document. Try again.");
    } catch {
      setUploadError("Couldn't remove that document. Check that the server is running.");
    } finally {
      setRemoving(false);
      setPendingRemove(null);
    }
  }

  function handleDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    handleUpload(e.dataTransfer.files);
  }

  async function handleSubmit(e?: FormEvent) {
    e?.preventDefault();
    const text = input.trim();
    if (!text || loading) return;

    setMessages((prev) => [...prev, { role: "user", content: text }]);
    setInput("");
    setLoading(true);

    try {
      const res = await fetch(`${API_URL}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: text }),
      });
      const data: { reply?: string; sources?: Source[]; error?: string } = await res.json();
      const reply = data.reply;
      if (!res.ok || !reply) throw new Error(data.error ?? `Request failed: ${res.status}`);
      setMessages((prev) => [...prev, { role: "assistant", content: reply, sources: data.sources }]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Something went wrong";
      setMessages((prev) => [...prev, { role: "assistant", content: msg, error: true }]);
    } finally {
      setLoading(false);
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      handleSubmit();
    }
  }

  return (
    <div
      className="relative flex h-dvh w-full flex-col bg-canvas md:flex-row"
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept={ACCEPT}
        multiple
        hidden
        onChange={(e) => handleUpload(e.target.files)}
      />

      {/* Documents panel */}
      <aside className="flex shrink-0 flex-col border-b border-line bg-surface md:w-72 md:border-b-0 md:border-r">
        <div className="flex h-14 items-center gap-2.5 border-b border-line px-5">
          <span aria-hidden className="grid size-7 place-items-center rounded-md bg-accent text-sm font-semibold text-on-accent">
            Q
          </span>
          <h1 className="text-[15px] font-semibold">Querio</h1>
        </div>

        <div className="flex items-center justify-between px-5 pb-2 pt-4">
          <h2 className="text-sm font-semibold">Documents</h2>
          <span className="rounded-full bg-subtle px-2 py-0.5 text-xs font-medium text-muted">{files.length}</span>
        </div>

        <ul className="flex gap-2 overflow-x-auto px-3 pb-3 md:flex-1 md:flex-col md:gap-0.5 md:overflow-y-auto">
          {files.length === 0 && !uploading && <li className="px-2 py-2 text-sm text-muted">No documents yet.</li>}
          {files.map((f) => (
            <li
              key={f.id}
              className="group flex shrink-0 items-center gap-2.5 rounded-md border border-line px-2 py-2 md:border-transparent md:hover:bg-subtle"
            >
              <span className="w-10 shrink-0 rounded border border-line bg-surface py-0.5 text-center text-[11px] font-medium text-muted">
                {extOf(f.name)}
              </span>
              <span className="min-w-0 max-w-[180px] flex-1 truncate text-sm md:max-w-none" title={f.name}>
                {f.name}
              </span>
              <button
                type="button"
                onClick={() => setPendingRemove(f)}
                aria-label={`Remove ${f.name}`}
                title="Remove"
                className="grid size-6 shrink-0 place-items-center rounded text-muted hover:bg-line hover:text-ink md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100"
              >
                <svg viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
                  <path d="M4 4l8 8M12 4l-8 8" />
                </svg>
              </button>
            </li>
          ))}
          {uploadingNames.map((name, i) => (
            <li
              key={`uploading-${i}`}
              aria-live="polite"
              className="flex shrink-0 items-center gap-2.5 rounded-md border border-line px-2 py-2 md:border-transparent"
            >
              <span className="grid w-10 shrink-0 place-items-center">
                <Spinner />
              </span>
              <span className="min-w-0 max-w-[180px] flex-1 md:max-w-none">
                <span className="block truncate text-sm text-muted" title={name}>
                  {name}
                </span>
                <span className="block text-xs text-muted">Processing…</span>
              </span>
            </li>
          ))}
        </ul>

        <div className="border-t border-line p-4">
          {uploadError && (
            <p role="alert" className="mb-3 rounded-md bg-danger-soft px-3 py-2 text-sm text-danger">
              {uploadError}
            </p>
          )}
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading}
            className="flex h-9 w-full items-center justify-center gap-2 rounded-md border border-line bg-surface text-sm font-medium hover:bg-subtle disabled:opacity-60"
          >
            {uploading ? (
              <Spinner />
            ) : (
              <svg viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
                <path d="M8 11V3M4.5 6.5L8 3l3.5 3.5M3 13h10" />
              </svg>
            )}
            {uploading ? "Uploading…" : "Upload documents"}
          </button>
          <p className="mt-2 text-center text-xs text-muted">PDF, DOCX, XLSX, MD or TXT, up to {maxFileSizeMb} MB each. You can also drag files here.</p>
        </div>
      </aside>

      {/* Conversation */}
      <section className="flex min-h-0 flex-1 flex-col">
        <header className="hidden h-14 shrink-0 items-center border-b border-line bg-surface px-6 md:flex">
          <h2 className="text-[15px] font-semibold">Ask your documents</h2>
          <span className="ml-3 text-sm text-muted">Answers use only the uploaded documents</span>
        </header>

        <main className="flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-3xl space-y-6 px-4 py-6 md:px-6 md:py-8">
            {messages.length === 0 && (
              <div className="rounded-lg border border-line bg-surface px-6 py-10 text-center md:mt-10">
                <h3 className="text-lg font-semibold">Ask a question about your documents</h3>
                <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-muted">
                  {files.length === 0
                    ? "Upload one or more documents first. Each answer cites the exact passages it is based on."
                    : `Searching ${files.length} ${files.length === 1 ? "document" : "documents"}. Each answer cites the exact passages it is based on.`}
                </p>
                {files.length === 0 && (
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={uploading}
                    className="mt-5 h-9 rounded-md bg-accent px-4 text-sm font-medium text-on-accent hover:bg-accent-hover disabled:opacity-60"
                  >
                    {uploading ? "Uploading…" : "Upload documents"}
                  </button>
                )}
              </div>
            )}

            {messages.map((m, i) =>
              m.role === "user" ? (
                <div key={i} className="flex justify-end">
                  <p className="max-w-[85%] whitespace-pre-wrap rounded-lg bg-accent px-4 py-2.5 text-[15px] leading-relaxed text-on-accent">
                    {m.content}
                  </p>
                </div>
              ) : m.error ? (
                <p key={i} role="alert" className="rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-sm text-danger">
                  {m.content}
                </p>
              ) : (
                <article key={i} className="rounded-lg border border-line bg-surface">
                  <div className="px-5 py-4">
                    <Answer
                      text={m.content}
                      cite={{ msgIndex: i, sourceIds: new Set((m.sources ?? []).map((s) => s.id)) }}
                    />
                  </div>

                  {m.sources && m.sources.length > 0 && (
                    <details className="group border-t border-line">
                      <summary className="flex cursor-pointer list-none items-center gap-2 px-5 py-3 text-sm font-semibold hover:bg-subtle [&::-webkit-details-marker]:hidden">
                        <svg
                          viewBox="0 0 16 16"
                          className="size-3.5 text-muted transition-transform group-open:rotate-90 motion-reduce:transition-none"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.8"
                          aria-hidden
                        >
                          <path d="M6 3.5L10.5 8 6 12.5" />
                        </svg>
                        Sources <span className="font-normal text-muted">({m.sources.length})</span>
                      </summary>
                      <ol className="pb-2">
                        {m.sources.map((s) => (
                          <li key={s.id} id={`m${i}-s${s.id}`} className="source-item flex gap-3 px-5 py-2.5">
                            <span className="mt-px grid size-5 shrink-0 place-items-center rounded bg-accent-soft text-xs font-semibold text-accent">
                              {s.id}
                            </span>
                            <div className="min-w-0 flex-1">
                              <p className="text-sm">
                                <span className="font-medium">{s.documentName}</span>
                                <span className="text-muted"> · Section {s.chunkIndex + 1}</span>
                              </p>
                              {s.quotes.map((q, qi) => (
                                <blockquote
                                  key={qi}
                                  className="mt-1.5 border-l-2 border-line pl-3 text-sm leading-relaxed text-muted"
                                >
                                  {q}
                                </blockquote>
                              ))}
                            </div>
                          </li>
                        ))}
                      </ol>
                    </details>
                  )}
                </article>
              ),
            )}

            {loading && (
              <div className="flex items-center gap-2 rounded-lg border border-line bg-surface px-5 py-4 text-sm text-muted" aria-live="polite">
                <Spinner />
                Searching your documents…
              </div>
            )}
            <div ref={bottomRef} />
          </div>
        </main>

        <form onSubmit={handleSubmit} className="border-t border-line bg-surface">
          <div className="mx-auto w-full max-w-3xl px-4 py-3 md:px-6 md:py-4">
            <div className="flex items-end gap-2 rounded-lg border border-line bg-surface p-1.5 focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/20">
              <label htmlFor="question" className="sr-only">
                Your question
              </label>
              <textarea
                id="question"
                rows={1}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder="Ask a question about your documents"
                className="field-sizing-content max-h-40 min-h-9 flex-1 resize-none bg-transparent px-2.5 py-1.5 text-[15px] leading-6 outline-none placeholder:text-muted focus-visible:outline-none"
              />
              <button
                type="submit"
                disabled={loading || !input.trim()}
                className="h-9 shrink-0 rounded-md bg-accent px-4 text-sm font-medium text-on-accent hover:bg-accent-hover disabled:opacity-40"
              >
                Send
              </button>
            </div>
            <p className="mt-1.5 hidden text-xs text-muted md:block">Enter to send, Shift + Enter for a new line</p>
          </div>
        </form>
      </section>

      <dialog
        ref={confirmRef}
        aria-labelledby="confirm-title"
        onClose={() => setPendingRemove(null)}
        className="m-auto w-[calc(100%-2rem)] max-w-md rounded-lg border border-line bg-surface p-0 text-ink shadow-xl backdrop:bg-black/40"
      >
        <div className="p-5">
          <h2 id="confirm-title" className="text-base font-semibold">
            Remove document?
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            <span className="font-medium text-ink">{pendingRemove?.name}</span> will be deleted along with everything
            indexed from it. Questions will no longer use it. This can&apos;t be undone.
          </p>
        </div>
        <div className="flex justify-end gap-2 border-t border-line bg-subtle px-5 py-3">
          <button
            type="button"
            onClick={() => setPendingRemove(null)}
            disabled={removing}
            autoFocus
            className="h-9 rounded-md border border-line bg-surface px-4 text-sm font-medium hover:bg-canvas disabled:opacity-60"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleRemove}
            disabled={removing}
            className="h-9 rounded-md bg-danger px-4 text-sm font-medium text-surface hover:opacity-90 disabled:opacity-60"
          >
            {removing ? "Removing…" : "Remove document"}
          </button>
        </div>
      </dialog>

      {dragging && (
        <div className="pointer-events-none absolute inset-3 grid place-items-center rounded-lg border-2 border-dashed border-accent bg-surface/90">
          <p className="text-lg font-medium text-accent">Drop files to upload</p>
        </div>
      )}
    </div>
  );
}
