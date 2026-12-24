/**
 * Markdown AST-aware message chunker powered by `marked.lexer()`.
 * Keeps code blocks, GFM tables, and paragraphs intact unless a single block exceeds `limit`.
 */
import { marked } from "marked";

function hardSplit(text: string, limit: number): string[] {
  const parts: string[] = [];
  for (let offset = 0; offset < text.length; offset += limit) {
    parts.push(text.slice(offset, offset + limit));
  }
  return parts;
}

export function splitChunks(text: string, limit: number): string[] {
  if (limit <= 0 || text.length <= limit) return [text];

  const blocks = marked
    .lexer(text, { gfm: true })
    .map((token) => token.raw)
    .filter((raw) => raw.length > 0);

  if (!blocks.length) return [text];

  const chunks: string[] = [];
  let buffer = "";

  const flush = () => {
    const trimmed = buffer.trimEnd();
    if (trimmed.length > 0) chunks.push(trimmed);
    buffer = "";
  };

  for (const raw of blocks) {
    const piece = raw.replace(/\n+$/, "");
    if (!piece) continue;

    if (piece.length > limit) {
      flush();
      for (const slice of hardSplit(piece, limit)) {
        if (slice.length > 0) chunks.push(slice);
      }
      continue;
    }

    const candidate = buffer ? `${buffer}\n\n${piece}` : piece;
    if (candidate.length > limit) {
      flush();
      buffer = piece;
    } else {
      buffer = candidate;
    }
  }

  flush();
  return chunks.length ? chunks : [text];
}
