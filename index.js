const express = require("express");
const pLimit = require("p-limit").default;
const pino = require("pino");
const { z } = require("zod");
const { PDFParse } = require("pdf-parse");

const app = express();
const logger = pino({ level: process.env.LOG_LEVEL || "info" });

app.use(express.json({ limit: "16mb" }));

const PORT = Number(process.env.PORT || 3001);
const WORKER_API_KEY = process.env.PDF_WORKER_API_KEY; // optional
const DOWNLOAD_TIMEOUT_MS = Number(process.env.DOWNLOAD_TIMEOUT_MS || 45000);
const PARSE_TIMEOUT_MS = Number(process.env.PARSE_TIMEOUT_MS || 45000);
const MAX_PDF_BYTES = Number(process.env.MAX_PDF_BYTES || 10 * 1024 * 1024); // 10MB
const CONCURRENCY = Number(process.env.PARSE_CONCURRENCY || 3);

const limit = pLimit(CONCURRENCY);

const bodySchema = z.object({
  url: z.string().url(),
});

function timeoutAbortController(ms) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), ms);
  return { controller, timeoutHandle: t };
}

async function parsePdfFromUrl(url) {
  // 1) Download PDF (public URL expected)
  const { controller, timeoutHandle } = timeoutAbortController(
    DOWNLOAD_TIMEOUT_MS,
  );

  let res;
  try {
    res = await fetch(url, {
      method: "GET",
      signal: controller.signal,
      redirect: "follow",
    });
  } finally {
    clearTimeout(timeoutHandle);
  }

  if (!res.ok) {
    return {
      ok: false,
      status: 502,
      error: { code: "DOWNLOAD_FAILED", message: `HTTP ${res.status}` },
    };
  }

  const contentType = res.headers.get("content-type") || "";
  if (contentType && !contentType.toLowerCase().includes("pdf")) {
    // Some blob/CDN responses might not return proper content-type; keep it strict-ish but not fatal.
    logger.warn({ contentType }, "Unexpected content-type for URL");
  }

  const arrayBuffer = await res.arrayBuffer();
  const buf = Buffer.from(arrayBuffer);

  if (buf.byteLength > MAX_PDF_BYTES) {
    return {
      ok: false,
      status: 413,
      error: { code: "FILE_TOO_LARGE", message: `PDF is > ${MAX_PDF_BYTES} bytes` },
    };
  }

  try {
    // 2) Parse PDF (pdf-parse v2 style)
    const parser = new PDFParse({ data: buf, verbosity: 0 });
    const textResult = await parser.getText();
    const text = (textResult?.text || "").trimEnd();
    const pageCount = Array.isArray(textResult?.pages)
      ? textResult.pages.length
      : undefined;
    const extractedChars = text.length;

    return {
      ok: true,
      value: {
        text: text, // empty string is allowed (partial success policy)
        pageCount,
        extractedChars,
      },
    };
  } catch (e) {
    return {
      ok: false,
      status: 422,
      error: {
        code: "PDF_CORRUPTED_OR_PARSE_FAILED",
        message: e?.message || "Failed to parse PDF",
      },
    };
  }
}

function requireApiKey(req, res) {
  if (!WORKER_API_KEY) return true; // API key not configured => no auth
  const got = req.headers["x-api-key"];
  if (!got || got !== WORKER_API_KEY) {
    res.status(401).json({ code: "UNAUTHORIZED", message: "Invalid or missing x-api-key" });
    return false;
  }
  return true;
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "pdf-worker" });
});

app.post("/parse-pdf", async (req, res) => {
  try {
    if (!requireApiKey(req, res)) return;

    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        code: "INVALID_INPUT",
        message: "Body must be { url: string (public URL) }",
      });
    }

    const { url } = parsed.data;

    const startedAt = Date.now();
    const result = await limit(() => parsePdfFromUrl(url));

    const ms = Date.now() - startedAt;
    if (result.ok) {
      logger.info({ ms, url, extractedChars: result.value.extractedChars }, "PDF parsed");
      return res.json(result.value);
    }

    logger.warn({ ms, url, error: result.error }, "PDF parse failed");
    return res.status(result.status).json(result.error);
  } catch (e) {
    logger.error({ err: e }, "Unexpected error");
    return res.status(500).json({
      code: "INTERNAL_ERROR",
      message: "Unexpected error",
    });
  }
});

app.listen(PORT, () => {
  logger.info(`pdf-worker listening on :${PORT}`);
});

