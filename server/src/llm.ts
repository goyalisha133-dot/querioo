import Anthropic from "@anthropic-ai/sdk";
import type { RetrievedChunk } from "./documents.js";

// No key passed: the SDK resolves credentials itself
// (ANTHROPIC_API_KEY -> ANTHROPIC_AUTH_TOKEN -> `ant auth login` profile).
const client = new Anthropic();

const MODEL = "claude-opus-5-5";

const STYLE = `Write for a non-expert reader: use plain, everyday words and short sentences. If you must use a technical term, explain it in a few words. Lead with the direct answer, then add only the details that help. Use a short list when it makes steps or options easier to follow.`;

// The prompt is the same for every question, so it is cached.
const SYSTEM_PROMPT = `You answer questions using ONLY the search results from the user's documents that come with each question.

Rules:
- Every fact in your answer must come from these search results. Do not use your own knowledge, even if you know the answer.
- If the search results don't answer the question, or only partly answer it, say plainly that your documents don't cover it (or which part they don't cover). Don't fill the gap from general knowledge or guess.
- The user doesn't know about search results or retrieval, so always talk about "your documents".

${STYLE}`;

export type Source = {
  id: number; // the [n] marker used in the answer
  documentName: string;
  chunkIndex: number;
  quotes: string[]; // the exact sentences the answer relied on
};

export type Answer = { answer: string; sources: Source[] };

// Each chunk becomes a search_result block, so Claude's built-in citations
// point back at the exact chunk that supports each sentence. A text block is
// the smallest citable unit, so the chunk is split into sentences to get
// precise quotes.
const toSearchResult = (c: RetrievedChunk): Anthropic.Beta.BetaSearchResultBlockParam => ({
  type: "search_result",
  source: `${c.documentName}#chunk-${c.chunkIndex}`,
  title: c.documentName,
  content: c.content
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((text) => ({ type: "text", text })),
  citations: { enabled: true },
});

export async function askClaude(message: string, chunks: RetrievedChunk[]): Promise<Answer> {
  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    output_config: { effort: "low" },
    // On a safety refusal, the API retries on a fallback model in the same call.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
    messages: [
      {
        role: "user",
        content: [...chunks.map(toSearchResult), { type: "text", text: message }],
      },
    ],
  });

  if (response.stop_reason === "refusal") {
    return { answer: "Sorry, I can't help with that request.", sources: [] };
  }

  // Number sources in the order they're first cited, and add [n] markers
  // after each cited piece of text.
  const sources: Source[] = [];
  const idBySearchResult = new Map<number, number>();
  let answer = "";

  for (const block of response.content) {
    if (block.type !== "text") continue;
    answer += block.text;

    const ids = new Set<number>();
    for (const cite of block.citations ?? []) {
      if (cite.type !== "search_result_location") continue;
      let id = idBySearchResult.get(cite.search_result_index);
      if (id === undefined) {
        const chunk = chunks[cite.search_result_index]!;
        id = sources.length + 1;
        idBySearchResult.set(cite.search_result_index, id);
        sources.push({ id, documentName: chunk.documentName, chunkIndex: chunk.chunkIndex, quotes: [] });
      }
      const source = sources[id - 1]!;
      if (!source.quotes.includes(cite.cited_text)) source.quotes.push(cite.cited_text);
      ids.add(id);
    }
    if (ids.size > 0) {
      // Put markers before trailing whitespace: "text.[1]\n", not "text.\n[1]".
      const markers = [...ids].map((id) => `[${id}]`).join("");
      answer = answer.replace(/\s*$/, (ws) => markers + ws);
    }
  }

  return { answer, sources };
}
