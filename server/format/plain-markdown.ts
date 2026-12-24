/**
 * Clean Markdown -> plain-text formatter for IM channels without native Markdown
 * rendering (e.g., WeChat iLink).
 *
 * Design invariants:
 *   - Plain text without Markdown syntax is returned unchanged (idempotent).
 *   - Fenced code block bodies and inline code spans NEVER have their contents
 *     rewritten (comments `# ...`, bold-like `**...**`, snake_case, math, etc.).
 *   - Identifiers (`foo_bar_baz`), math (`2 * 3 * 4`), and URLs are never mangled.
 */

export interface PlainMarkdownOptions {
  /** Keep opening/closing triple-backtick/tilde fence lines intact while still
   * leaving the fenced body untouched. Useful before fence-aware AST chunkers.
   * Defaults to `false` (strips fence delimiter lines). */
  preserveCodeFences?: boolean;
}

const TOKEN_OPEN = "\uE000";
const TOKEN_CLOSE = "\uE001";
const TOKEN_RE = /\uE000(\d+)\uE001/g;

const FENCE_OPEN_RE = /^([ \t]{0,3})(`{3,}|~{3,})([^\n]*)$/;
const FENCE_CLOSE_RE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/;
const HR_RE = /^[ \t]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const HEADING_RE = /^[ \t]{0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/;
const BLOCKQUOTE_RE = /^[ \t]{0,3}((?:>[ \t]?)+)(.*)$/;
const BULLET_RE = /^([ \t]*)[-*+][ \t]+(.*)$/;
const ORDERED_LIST_RE = /^([ \t]*\d+[.)][ \t]+)(.*)$/;
const TABLE_SEP_RE =
  /^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$|^[ \t]*\|[ \t]*:?-{3,}:?[ \t]*\|[ \t]*$/;
const LINK_SCHEME_RE = /^(?:[a-z][a-z0-9+.-]*:|\/|\.\.?\/|#)/i;

function matchFenceOpening(line: string): { char: "`" | "~"; length: number } | null {
  const m = FENCE_OPEN_RE.exec(line);
  if (!m) return null;
  const fence = m[2]!;
  const info = m[3] ?? "";
  // CommonMark: backtick fence info strings cannot contain backticks (prevents
  // matching single-line inline code spans like ```foo```).
  if (fence[0] === "`" && info.includes("`")) return null;
  return { char: fence[0] as "`" | "~", length: fence.length };
}

function isFenceClosing(line: string, opening: { char: "`" | "~"; length: number }): boolean {
  const m = FENCE_CLOSE_RE.exec(line);
  if (!m) return false;
  const fence = m[1]!;
  return fence[0] === opening.char && fence.length >= opening.length;
}

function hasUnescapedPipe(line: string): boolean {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === "\\" && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (line[i] === "|") return true;
  }
  return false;
}

function parseTableCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function extractInlineCodeSpans(line: string, stash: (value: string) => string): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      out += line[i]!;
      i += 1;
      continue;
    }
    let openLen = 0;
    while (i + openLen < line.length && line[i + openLen] === "`") openLen += 1;

    // Find an exact-length closing backtick run.
    let search = i + openLen;
    let found = -1;
    while (search < line.length) {
      if (line[search] !== "`") {
        search += 1;
        continue;
      }
      let closeLen = 0;
      while (search + closeLen < line.length && line[search + closeLen] === "`") closeLen += 1;
      if (closeLen === openLen) {
        found = search;
        break;
      }
      search += closeLen;
    }

    if (found === -1) {
      out += line.slice(i, i + openLen);
      i += openLen;
      continue;
    }

    let inner = line.slice(i + openLen, found);
    // CommonMark single-space stripping for code spans like `` `code` ``.
    if (inner.length >= 2 && inner.startsWith(" ") && inner.endsWith(" ") && /[^ ]/.test(inner)) {
      inner = inner.slice(1, -1);
    }
    out += stash(inner);
    i = found + openLen;
  }
  return out;
}

function parseLinkDestination(rawDest: string): string | null {
  const trimmed = rawDest.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("<")) {
    const end = trimmed.indexOf(">");
    if (end === -1) return null;
    const url = trimmed.slice(1, end).trim();
    const rest = trimmed.slice(end + 1).trim();
    if (rest && !/^(?:"[^"]*"|'[^']*'|\([^)]*\))$/.test(rest)) return null;
    return LINK_SCHEME_RE.test(url) ? url : null;
  }

  const wsMatch = /\s/.exec(trimmed);
  if (!wsMatch) {
    return LINK_SCHEME_RE.test(trimmed) ? trimmed : null;
  }
  const url = trimmed.slice(0, wsMatch.index);
  const rest = trimmed.slice(wsMatch.index).trim();
  if (!/^(?:"[^"]*"|'[^']*'|\([^)]*\))$/.test(rest)) return null;
  return LINK_SCHEME_RE.test(url) ? url : null;
}

function extractMarkdownLinks(
  line: string,
  stash: (value: string) => string,
  restore: (text: string) => string,
): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    const isImage = line[i] === "!" && line[i + 1] === "[";
    if (!isImage && line[i] !== "[") {
      out += line[i]!;
      i += 1;
      continue;
    }

    const bracketStart = isImage ? i + 1 : i;
    let depth = 0;
    let closeBracket = -1;
    for (let j = bracketStart; j < line.length; j += 1) {
      if (line[j] === "\\" && j + 1 < line.length) {
        j += 1;
        continue;
      }
      if (line[j] === "[") depth += 1;
      else if (line[j] === "]") {
        depth -= 1;
        if (depth === 0) {
          closeBracket = j;
          break;
        }
      }
    }

    if (closeBracket === -1 || line[closeBracket + 1] !== "(") {
      out += line[i]!;
      i += 1;
      continue;
    }

    // Scan destination with balanced parentheses support (e.g. Wikipedia URLs).
    let parenDepth = 0;
    let closeParen = -1;
    for (let j = closeBracket + 1; j < line.length; j += 1) {
      if (line[j] === "\\" && j + 1 < line.length) {
        j += 1;
        continue;
      }
      if (line[j] === "(") parenDepth += 1;
      else if (line[j] === ")") {
        parenDepth -= 1;
        if (parenDepth === 0) {
          closeParen = j;
          break;
        }
      }
    }

    if (closeParen === -1) {
      out += line[i]!;
      i += 1;
      continue;
    }

    const rawLabel = line.slice(bracketStart + 1, closeBracket);
    const rawDest = line.slice(closeBracket + 2, closeParen);
    const url = parseLinkDestination(rawDest);
    if (!url) {
      out += line[i]!;
      i += 1;
      continue;
    }

    const formattedLabel = formatEmphasis(rawLabel).trim();
    const resolvedLabel = restore(formattedLabel).trim();
    let rendered: string;
    if (!resolvedLabel || resolvedLabel === url) {
      rendered = url;
    } else if (resolvedLabel.includes(url)) {
      rendered = formattedLabel;
    } else {
      rendered = `${formattedLabel} (${url})`;
    }

    out += stash(rendered);
    i = closeParen + 1;
  }
  return out;
}

function protectBareUrls(line: string, stash: (value: string) => string): string {
  // Angle-bracket autolinks: <https://example.com> -> https://example.com
  const withoutAutolinks = line.replace(/<((?:https?:\/\/|mailto:)[^\s<>]+)>/gi, (_m, url: string) =>
    stash(url),
  );
  // Protect remaining bare URLs while leaving trailing Markdown emphasis/punctuation outside.
  return withoutAutolinks.replace(/https?:\/\/[^\s<>]+/gi, (match) => {
    let url = match;
    let suffix = "";
    while (url.length > 0) {
      const last = url[url.length - 1]!;
      if (/[*_~`.,;:!?]/.test(last)) {
        suffix = last + suffix;
        url = url.slice(0, -1);
        continue;
      }
      if (last === ")") {
        const opens = (url.match(/\(/g) ?? []).length;
        const closes = (url.match(/\)/g) ?? []).length;
        if (closes > opens) {
          suffix = last + suffix;
          url = url.slice(0, -1);
          continue;
        }
      }
      if (last === "]") {
        const opens = (url.match(/\[/g) ?? []).length;
        const closes = (url.match(/\]/g) ?? []).length;
        if (closes > opens) {
          suffix = last + suffix;
          url = url.slice(0, -1);
          continue;
        }
      }
      break;
    }
    return `${stash(url)}${suffix}`;
  });
}

function formatEmphasis(text: string): string {
  let out = text;
  // Bold + italic
  out = out.replace(/(?<!\*)\*\*\*(?=\S)(.+?)(?<=\S)\*\*\*(?!\*)/g, "$1");
  out = out.replace(/(?<![A-Za-z0-9_])___(?=\S)(.+?)(?<=\S)___(?![A-Za-z0-9_])/g, "$1");
  // Bold
  out = out.replace(/(?<!\*)\*\*(?=\S)(.+?)(?<=\S)\*\*(?!\*)/g, "$1");
  out = out.replace(/(?<![A-Za-z0-9_])__(?=\S)(.+?)(?<=\S)__(?![A-Za-z0-9_])/g, "$1");
  // Strikethrough
  out = out.replace(/(?<!~)~~(?=\S)(.+?)(?<=\S)~~(?!~)/g, "$1");
  // Second pass on bold for ~~**text**~~ nesting
  out = out.replace(/(?<!\*)\*\*(?=\S)(.+?)(?<=\S)\*\*(?!\*)/g, "$1");
  out = out.replace(/(?<![A-Za-z0-9_])__(?=\S)(.+?)(?<=\S)__(?![A-Za-z0-9_])/g, "$1");
  // Italic (*text* guarded against math like 2 * 3 * 4 and 2*3*4; _text_ guarded against snake_case)
  out = out.replace(/(?<![\d*])\*(?![\s*])([^*\n]+?)(?<![\s*])\*(?![\d*])/g, "$1");
  out = out.replace(/(?<![A-Za-z0-9_])_(?![\s_])([^_\n]+?)(?<![\s_])_(?![A-Za-z0-9_])/g, "$1");
  return out;
}

function formatInlineMarkdown(line: string): string {
  if (!line) return line;
  const tokens: string[] = [];
  const stash = (value: string): string => {
    const idx = tokens.push(value) - 1;
    return `${TOKEN_OPEN}${idx}${TOKEN_CLOSE}`;
  };
  const restore = (text: string): string => {
    let result = text;
    while (TOKEN_RE.test(result)) {
      TOKEN_RE.lastIndex = 0;
      result = result.replace(TOKEN_RE, (_m, rawIdx: string) => tokens[Number(rawIdx)] ?? "");
    }
    TOKEN_RE.lastIndex = 0;
    return result;
  };

  let out = extractInlineCodeSpans(line, stash);
  out = extractMarkdownLinks(out, stash, restore);
  out = protectBareUrls(out, stash);
  out = formatEmphasis(out);
  return restore(out);
}

function formatSingleLine(line: string): string {
  if (!line.trim()) return "";

  if (HR_RE.test(line)) {
    return "────────";
  }

  const heading = HEADING_RE.exec(line);
  if (heading) {
    const title = formatInlineMarkdown(heading[1]!.trim());
    if (!title) return "";
    if (title.startsWith("【") && title.endsWith("】")) return title;
    return `【${title}】`;
  }

  const quote = BLOCKQUOTE_RE.exec(line);
  if (quote) {
    const depth = (quote[1]!.match(/>/g) ?? []).length;
    const prefix = "│ ".repeat(depth);
    const inner = quote[2]!;
    if (!inner.trim()) return prefix.trimEnd();
    return `${prefix}${formatSingleLine(inner)}`;
  }

  const bullet = BULLET_RE.exec(line);
  if (bullet) {
    return `${bullet[1]!}• ${formatInlineMarkdown(bullet[2]!)}`;
  }

  const ordered = ORDERED_LIST_RE.exec(line);
  if (ordered) {
    return `${ordered[1]!}${formatInlineMarkdown(ordered[2]!)}`;
  }

  return formatInlineMarkdown(line);
}

/**
 * Convert Markdown into crisp plain text suitable for WeChat and other plain-text
 * IM channels while preserving code block bodies, URLs, snake_case identifiers,
 * math expressions, and list indentation.
 */
export function formatPlainTextMarkdown(input: string, options?: PlainMarkdownOptions): string {
  if (!input) return "";
  const preserveCodeFences = options?.preserveCodeFences === true;
  const lines = input.replace(/\r\n?/g, "\n").split("\n");
  const output: Array<{ text: string; isCode: boolean }> = [];

  let activeFence: { char: "`" | "~"; length: number } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;

    if (activeFence) {
      if (isFenceClosing(line, activeFence)) {
        if (preserveCodeFences) output.push({ text: line, isCode: true });
        activeFence = null;
      } else {
        output.push({ text: line, isCode: true });
      }
      continue;
    }

    const fenceOpening = matchFenceOpening(line);
    if (fenceOpening) {
      activeFence = fenceOpening;
      if (preserveCodeFences) output.push({ text: line, isCode: true });
      continue;
    }

    // Markdown GFM table: header row + separator row + 0..N body rows.
    if (i + 1 < lines.length && hasUnescapedPipe(line) && TABLE_SEP_RE.test(lines[i + 1]!)) {
      const formatRow = (rowLine: string): string =>
        parseTableCells(rowLine)
          .map((cell) => formatInlineMarkdown(cell))
          .filter((cell) => cell.length > 0)
          .join(" · ");

      const headerFormatted = formatRow(line);
      if (headerFormatted) output.push({ text: headerFormatted, isCode: false });

      let j = i + 2;
      while (j < lines.length) {
        const nextLine = lines[j]!;
        if (!nextLine.trim() || matchFenceOpening(nextLine) || !hasUnescapedPipe(nextLine)) {
          break;
        }
        if (!TABLE_SEP_RE.test(nextLine)) {
          const rowFormatted = formatRow(nextLine);
          if (rowFormatted) output.push({ text: rowFormatted, isCode: false });
        }
        j += 1;
      }
      i = j - 1;
      continue;
    }

    output.push({ text: formatSingleLine(line), isCode: false });
  }

  // Drop leading/trailing blank lines; only trim inline edge whitespace on non-code lines
  // so leading indentation inside fenced code blocks stays aligned.
  let start = 0;
  let end = output.length;
  while (start < end && output[start]!.text.trim() === "") start += 1;
  while (end > start && output[end - 1]!.text.trim() === "") end -= 1;
  const sliced = output.slice(start, end);
  if (sliced.length === 0) return "";
  if (!sliced[0]!.isCode) {
    sliced[0] = { text: sliced[0]!.text.trimStart(), isCode: false };
  }
  const lastIdx = sliced.length - 1;
  if (!sliced[lastIdx]!.isCode) {
    sliced[lastIdx] = { text: sliced[lastIdx]!.text.trimEnd(), isCode: false };
  }

  return sliced
    .map((entry) => entry.text)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
}
