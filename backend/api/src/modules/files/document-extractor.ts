import { createHash } from "node:crypto";
import { inflateRawSync, inflateSync } from "node:zlib";

export const SUPPORTED_EXTENSIONS = ["pdf", "txt", "md", "docx", "csv", "xlsx"] as const;
export type SupportedExtension = (typeof SUPPORTED_EXTENSIONS)[number];

export const MIME_BY_EXTENSION: Record<SupportedExtension, string> = {
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  csv: "text/csv",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

const ALLOWED_DECLARED_MIMES: Record<SupportedExtension, string[]> = {
  pdf: ["application/pdf"],
  txt: ["text/plain"],
  md: ["text/markdown", "text/x-markdown", "text/plain"],
  docx: [MIME_BY_EXTENSION.docx],
  csv: ["text/csv", "application/csv", "text/plain", "application/vnd.ms-excel"],
  xlsx: [MIME_BY_EXTENSION.xlsx],
};

export const EXTRACTION_LIMITS = {
  maxZipEntries: 2000,
  maxZipEntryUncompressedBytes: 25 * 1024 * 1024,
  maxZipTotalUncompressedBytes: 60 * 1024 * 1024,
  maxZipCompressionRatio: 100,
  maxPdfStreamBytes: 10 * 1024 * 1024,
  maxPdfTotalBytes: 40 * 1024 * 1024,
  maxTextChars: 200_000,
  maxSheets: 10,
  maxRowsPerSheet: 5000,
} as const;

export class DocumentExtractionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ExtractionResult {
  text: string;
  summary: string;
  detectedMimeType: string;
  metadata: Record<string, unknown>;
}

export function getSupportedExtension(filename: string): SupportedExtension | null {
  const idx = filename.lastIndexOf(".");
  if (idx < 0) return null;
  const ext = filename.slice(idx + 1).toLowerCase();
  return (SUPPORTED_EXTENSIONS as readonly string[]).includes(ext)
    ? (ext as SupportedExtension)
    : null;
}

export function isDeclaredMimeAllowed(ext: SupportedExtension, mime: string): boolean {
  const m = mime.toLowerCase().split(";")[0]!.trim();
  return m === "application/octet-stream" || ALLOWED_DECLARED_MIMES[ext].includes(m);
}

export function sha256OfBuffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

// ---------------------------------------------------------------- ZIP reader

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export function readZipEntries(buf: Buffer): ZipEntry[] {
  if (buf.length < 22) throw new DocumentExtractionError("invalid_zip", "Archive too small.");
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new DocumentExtractionError("invalid_zip", "ZIP directory not found.");
  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new DocumentExtractionError("zip64_unsupported", "ZIP64 archives are not supported.");
  }
  if (total > EXTRACTION_LIMITS.maxZipEntries) {
    throw new DocumentExtractionError("zip_too_many_entries", "Archive has too many entries.");
  }
  if (cdOffset + cdSize > buf.length) {
    throw new DocumentExtractionError("invalid_zip", "Corrupt ZIP directory.");
  }
  const entries: ZipEntry[] = [];
  let pos = cdOffset;
  let declaredTotal = 0;
  for (let n = 0; n < total; n++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new DocumentExtractionError("invalid_zip", "Corrupt ZIP entry.");
    }
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.toString("utf8", pos + 46, pos + 46 + nameLen);
    if (name.includes("..") || name.startsWith("/") || name.includes("\\")) {
      throw new DocumentExtractionError("zip_path_traversal", "Archive contains unsafe paths.");
    }
    if (uncompressedSize > EXTRACTION_LIMITS.maxZipEntryUncompressedBytes) {
      throw new DocumentExtractionError("zip_bomb", "Archive entry is too large when expanded.");
    }
    if (
      uncompressedSize > 1024 * 1024 &&
      compressedSize > 0 &&
      uncompressedSize / compressedSize > EXTRACTION_LIMITS.maxZipCompressionRatio
    ) {
      throw new DocumentExtractionError("zip_bomb", "Archive compression ratio is suspicious.");
    }
    declaredTotal += uncompressedSize;
    if (declaredTotal > EXTRACTION_LIMITS.maxZipTotalUncompressedBytes) {
      throw new DocumentExtractionError("zip_bomb", "Archive is too large when expanded.");
    }
    entries.push({ name, method, compressedSize, uncompressedSize, localHeaderOffset });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

export function readZipEntry(buf: Buffer, entry: ZipEntry): Buffer {
  const off = entry.localHeaderOffset;
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== 0x04034b50) {
    throw new DocumentExtractionError("invalid_zip", "Corrupt local header.");
  }
  const nameLen = buf.readUInt16LE(off + 26);
  const extraLen = buf.readUInt16LE(off + 28);
  const start = off + 30 + nameLen + extraLen;
  const raw = buf.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) {
    if (raw.length > EXTRACTION_LIMITS.maxZipEntryUncompressedBytes) {
      throw new DocumentExtractionError("zip_bomb", "Entry too large.");
    }
    return raw;
  }
  if (entry.method !== 8) {
    throw new DocumentExtractionError("zip_unsupported_method", "Unsupported ZIP compression.");
  }
  try {
    // Enforce the limit on actual output, not on declared sizes (which can lie).
    const out = inflateRawSync(raw, {
      maxOutputLength: EXTRACTION_LIMITS.maxZipEntryUncompressedBytes,
    });
    return out;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
      throw new DocumentExtractionError("zip_bomb", "Archive entry expands beyond limit.");
    }
    throw new DocumentExtractionError("invalid_zip", "Failed to inflate archive entry.");
  }
}

function openOoxml(buf: Buffer, required: string): Map<string, ZipEntry> {
  const entries = readZipEntries(buf);
  const map = new Map(entries.map((e) => [e.name, e]));
  if (!map.has("[Content_Types].xml") || !map.has(required)) {
    throw new DocumentExtractionError(
      "magic_mismatch",
      "File content does not match the declared document type."
    );
  }
  return map;
}

// ---------------------------------------------------------------- helpers

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => safeCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function safeCodePoint(n: number): string {
  if (!Number.isFinite(n) || n < 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return "";
  return String.fromCodePoint(n);
}

function normalizeText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
}

function decodeUtf8Strict(buf: Buffer): string {
  if (buf.includes(0)) {
    throw new DocumentExtractionError("magic_mismatch", "Binary content in a text document.");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf).replace(/^\uFEFF/, "");
  } catch {
    throw new DocumentExtractionError("invalid_encoding", "Text file is not valid UTF-8.");
  }
}

function buildSummary(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 400 ? `${flat.slice(0, 397)}...` : flat;
}

function finalize(
  rawText: string,
  detectedMimeType: string,
  metadata: Record<string, unknown>
): ExtractionResult {
  let text = normalizeText(rawText).trim();
  let truncated = false;
  if (text.length > EXTRACTION_LIMITS.maxTextChars) {
    text = text.slice(0, EXTRACTION_LIMITS.maxTextChars);
    truncated = true;
  }
  return {
    text,
    summary: buildSummary(text),
    detectedMimeType,
    metadata: { ...metadata, truncated, charCount: text.length },
  };
}

// ---------------------------------------------------------------- formats

function extractDocx(buf: Buffer): ExtractionResult {
  const map = openOoxml(buf, "word/document.xml");
  const xml = readZipEntry(buf, map.get("word/document.xml")!).toString("utf8");
  const text = decodeXmlEntities(
    xml
      .replace(/<w:tab\s*\/>/g, "\t")
      .replace(/<w:(?:br|cr)\s*\/?>/g, "\n")
      .replace(/<\/w:p>/g, "\n")
      .replace(/<[^>]+>/g, "")
  );
  return finalize(text, MIME_BY_EXTENSION.docx, { format: "docx" });
}

function colIndex(ref: string): number {
  const m = /^([A-Z]+)/.exec(ref);
  if (!m) return 0;
  let n = 0;
  for (const ch of m[1]!) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function extractXlsx(buf: Buffer): ExtractionResult {
  const map = openOoxml(buf, "xl/workbook.xml");
  const shared: string[] = [];
  const ssEntry = map.get("xl/sharedStrings.xml");
  if (ssEntry) {
    const xml = readZipEntry(buf, ssEntry).toString("utf8");
    for (const si of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      const parts = [...si[1]!.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]!);
      shared.push(decodeXmlEntities(parts.join("")));
    }
  }
  const sheetNames = [...map.keys()]
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    .sort((a, b) => parseInt(a.replace(/\D/g, ""), 10) - parseInt(b.replace(/\D/g, ""), 10))
    .slice(0, EXTRACTION_LIMITS.maxSheets);

  const out: string[] = [];
  let rowsTotal = 0;
  let rowsTruncated = false;
  for (const name of sheetNames) {
    const xml = readZipEntry(buf, map.get(name)!).toString("utf8");
    out.push(`# ${name.replace(/^xl\/worksheets\//, "").replace(/\.xml$/, "")}`);
    let rows = 0;
    for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      if (rows >= EXTRACTION_LIMITS.maxRowsPerSheet) {
        rowsTruncated = true;
        break;
      }
      const cells: string[] = [];
      for (const c of row[1]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1]!;
        const inner = c[2] ?? "";
        const ref = /\br="([A-Z]+\d+)"/.exec(attrs)?.[1] ?? "A1";
        const type = /\bt="([^"]+)"/.exec(attrs)?.[1];
        let value = "";
        if (type === "s") {
          const idx = Number(/<v>([\s\S]*?)<\/v>/.exec(inner)?.[1]);
          value = shared[idx] ?? "";
        } else if (type === "inlineStr") {
          value = decodeXmlEntities(
            [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]!).join("")
          );
        } else {
          value = decodeXmlEntities(/<v>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? "");
        }
        cells[Math.min(colIndex(ref), 500)] = value;
      }
      out.push(Array.from(cells, (v) => v ?? "").join("\t"));
      rows++;
      rowsTotal++;
    }
  }
  return finalize(out.join("\n"), MIME_BY_EXTENSION.xlsx, {
    format: "xlsx",
    sheets: sheetNames.length,
    rows: rowsTotal,
    rowsTruncated,
  });
}

function unescapePdfString(s: string): string {
  return s
    .replace(/\\([nrtbf()\\])/g, (_, c: string) =>
      ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "(": "(", ")": ")", "\\": "\\" })[c] ?? c
    )
    .replace(/\\([0-7]{1,3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));
}

function extractPdf(buf: Buffer): ExtractionResult {
  const latin = buf.toString("latin1");
  if (/\/Encrypt\b/.test(latin)) {
    throw new DocumentExtractionError("pdf_encrypted", "Encrypted PDFs are not supported.");
  }
  const pageCount = (latin.match(/\/Type\s*\/Page\b(?!s)/g) ?? []).length;
  const chunks: string[] = [];
  let totalInflated = 0;
  const streamRe = /<<([\s\S]{0,2000}?)>>\s*stream\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = streamRe.exec(latin)) !== null) {
    const dict = m[1]!;
    const start = m.index + m[0].length;
    const end = latin.indexOf("endstream", start);
    if (end < 0) break;
    let data = buf.subarray(start, end);
    if (/\/FlateDecode/.test(dict)) {
      try {
        data = inflateSync(data, { maxOutputLength: EXTRACTION_LIMITS.maxPdfStreamBytes });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
          throw new DocumentExtractionError("pdf_bomb", "PDF stream expands beyond limit.");
        }
        continue;
      }
    } else if (/\/Filter/.test(dict)) {
      continue;
    }
    totalInflated += data.length;
    if (totalInflated > EXTRACTION_LIMITS.maxPdfTotalBytes) {
      throw new DocumentExtractionError("pdf_bomb", "PDF expands beyond limit.");
    }
    const content = data.toString("latin1");
    if (!/\b(?:BT|Tj|TJ)\b/.test(content)) continue;
    const lineParts: string[] = [];
    for (const op of content.matchAll(/\[((?:[^\]\\]|\\.)*)\]\s*TJ|\(((?:[^()\\]|\\.)*)\)\s*(?:Tj|'|")|\bET\b/g)) {
      if (op[1] !== undefined) {
        const parts = [...op[1].matchAll(/\(((?:[^()\\]|\\.)*)\)|(-?\d+(?:\.\d+)?)/g)].map((p) =>
          p[1] !== undefined ? unescapePdfString(p[1]) : Number(p[2]) < -200 ? " " : ""
        );
        lineParts.push(parts.join(""));
      } else if (op[2] !== undefined) {
        lineParts.push(unescapePdfString(op[2]));
      } else {
        lineParts.push("\n");
      }
    }
    chunks.push(lineParts.join(" ").replace(/ ?\n ?/g, "\n"));
  }
  return finalize(chunks.join("\n"), MIME_BY_EXTENSION.pdf, {
    format: "pdf",
    pages: pageCount,
  });
}

function extractCsv(buf: Buffer): ExtractionResult {
  const text = decodeUtf8Strict(buf);
  const lines = normalizeText(text).split("\n");
  return finalize(text, "text/csv", {
    format: "csv",
    rows: lines.filter((l) => l.trim().length > 0).length,
    header: (lines[0] ?? "").slice(0, 500),
  });
}

// ---------------------------------------------------------------- public API

/** Cheap magic-byte validation, run at upload completion (before queueing). */
export function validateMagicBytes(ext: SupportedExtension, buf: Buffer): void {
  switch (ext) {
    case "pdf":
      if (buf.subarray(0, 1024).indexOf("%PDF-") < 0) {
        throw new DocumentExtractionError("magic_mismatch", "File is not a valid PDF.");
      }
      return;
    case "docx":
    case "xlsx":
      if (
        buf.length < 4 ||
        buf[0] !== 0x50 ||
        buf[1] !== 0x4b ||
        buf[2] !== 0x03 ||
        buf[3] !== 0x04
      ) {
        throw new DocumentExtractionError("magic_mismatch", "File is not a valid Office document.");
      }
      return;
    default: {
      const head = buf.subarray(0, 8192);
      if (head.includes(0)) {
        throw new DocumentExtractionError("magic_mismatch", "Binary content in a text document.");
      }
      // Reject well-known binary signatures disguised as text.
      const sig = head.subarray(0, 4).toString("latin1");
      if (sig === "%PDF" || sig.startsWith("PK\x03\x04") || sig.startsWith("MZ") || sig === "\x7fELF") {
        throw new DocumentExtractionError("magic_mismatch", "Content does not match text type.");
      }
    }
  }
}

export function extractDocument(ext: SupportedExtension, buf: Buffer): ExtractionResult {
  validateMagicBytes(ext, buf);
  switch (ext) {
    case "pdf":
      return extractPdf(buf);
    case "docx":
      return extractDocx(buf);
    case "xlsx":
      return extractXlsx(buf);
    case "csv":
      return extractCsv(buf);
    case "md":
      return finalize(decodeUtf8Strict(buf), "text/markdown", { format: "md" });
    case "txt":
      return finalize(decodeUtf8Strict(buf), "text/plain", { format: "txt" });
  }
}
