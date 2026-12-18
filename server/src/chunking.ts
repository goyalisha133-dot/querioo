const CHUNK_SIZE = 1000; // characters
const CHUNK_OVERLAP = 150; // characters repeated between neighbouring chunks

// Packs paragraphs into ~CHUNK_SIZE chunks; paragraphs that are too long are
// split by fixed-size windows. Overlap keeps context that spans a boundary.
export function chunkText(text: string): string[] {
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .flatMap(splitLong);

  const chunks: string[] = [];
  let current = "";
  for (const para of paragraphs) {
    if (current && current.length + para.length + 2 > CHUNK_SIZE) {
      chunks.push(current);
      current = current.slice(-CHUNK_OVERLAP);
    }
    current = current ? `${current}\n\n${para}` : para;
  }
  if (current) chunks.push(current);
  return chunks;
}

function splitLong(para: string): string[] {
  if (para.length <= CHUNK_SIZE) return [para];
  const parts: string[] = [];
  for (let start = 0; start < para.length; start += CHUNK_SIZE - CHUNK_OVERLAP) {
    parts.push(para.slice(start, start + CHUNK_SIZE));
  }
  return parts;
}
