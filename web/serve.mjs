#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const IS_DIST =
  fs.existsSync(path.join(__dirname, 'assets')) &&
  fs.existsSync(path.join(__dirname, 'web'));
const REPO_ROOT = path.resolve(__dirname, '..');

const ROOTS = IS_DIST
  ? {
      assets: path.resolve(__dirname, 'assets'),
      build: path.resolve(__dirname, 'build'),
      web: path.resolve(__dirname, 'web'),
    }
  : {
      assets: path.resolve(REPO_ROOT, 'web-assets'),
      build: path.resolve(REPO_ROOT, 'build-wasm'),
      web: path.resolve(REPO_ROOT, 'web'),
    };

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.pack': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.dat': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function parsePort(argv) {
  let port = 8083;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' && i + 1 < argv.length) {
      port = Number.parseInt(argv[++i], 10);
    } else if (a.startsWith('--port=')) {
      port = Number.parseInt(a.slice('--port='.length), 10);
    }
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }
  return port;
}

function setSecurityHeaders(res) {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Encoding', 'identity');
}

function resolveRequestPath(rawPathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    return null;
  }

  let rootDir = ROOTS.web;
  let rel = decoded;
  if (decoded === '/assets' || decoded.startsWith('/assets/')) {
    rootDir = ROOTS.assets;
    rel = decoded.slice('/assets'.length);
  } else if (decoded === '/build' || decoded.startsWith('/build/')) {
    rootDir = ROOTS.build;
    rel = decoded.slice('/build'.length);
  }

  if (rel === '' || rel === '/') {
    rel = rootDir === ROOTS.web ? '/index.html' : '';
  }

  // Reject explicit traversal segments even before resolve
  const segments = rel.split('/');
  if (segments.some((s) => s === '..')) {
    return null;
  }

  const trimmed = rel.replace(/^\/+/, '');
  const full = path.resolve(rootDir, trimmed);
  const rootPrefix = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
  if (full !== rootDir && !full.startsWith(rootPrefix)) {
    return null;
  }
  return full;
}

function parseRangeHeader(header, totalSize) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, startStr, endStr] = m;
  if (startStr === '' && endStr === '') return null;

  let start;
  let end;
  if (startStr === '') {
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    if (totalSize === 0) return null;
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else if (endStr === '') {
    start = Number.parseInt(startStr, 10);
    if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) return null;
    end = totalSize - 1;
  } else {
    start = Number.parseInt(startStr, 10);
    end = Number.parseInt(endStr, 10);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      start >= totalSize
    ) {
      return null;
    }
    end = Math.min(end, totalSize - 1);
  }
  return { start, end };
}

function logRequest(method, urlPath, status, extra = '') {
  const suffix = extra ? ` ${extra}` : '';
  process.stdout.write(`${method} ${urlPath} -> ${status}${suffix}\n`);
}

const server = http.createServer((req, res) => {
  setSecurityHeaders(res);

  const method = req.method || 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    res.statusCode = 405;
    res.setHeader('Allow', 'GET, HEAD');
    res.end('Method Not Allowed\n');
    logRequest(method, req.url || '/', 405);
    return;
  }

  const rawUrl = req.url || '/';
  const rawPathOnly = rawUrl.split('?', 1)[0].split('#', 1)[0];
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
  } catch {
    res.statusCode = 400;
    res.end('Bad Request\n');
    logRequest(method, rawUrl, 400);
    return;
  }

  const filePath = resolveRequestPath(rawPathOnly) && resolveRequestPath(parsedUrl.pathname);
  if (!filePath) {
    res.statusCode = 403;
    res.end('Forbidden\n');
    logRequest(method, parsedUrl.pathname, 403);
    return;
  }

  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      res.statusCode = 404;
      res.end('Not Found\n');
      logRequest(method, parsedUrl.pathname, 404);
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME[ext] || 'application/octet-stream';
    res.setHeader('Content-Type', contentType);
    if (ext === '.pack' || ext === '.wasm' || ext === '.mp3' || ext === '.webm') {
      res.setHeader('Cache-Control', 'no-cache');
    } else {
      res.setHeader('Cache-Control', 'no-store');
    }

    const total = st.size;
    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const range = parseRangeHeader(rangeHeader, total);
      if (!range) {
        res.statusCode = 416;
        res.setHeader('Content-Range', `bytes */${total}`);
        res.setHeader('Content-Length', '0');
        res.end();
        logRequest(method, parsedUrl.pathname, 416, `range=${rangeHeader}`);
        return;
      }
      const chunkLen = range.end - range.start + 1;
      res.statusCode = 206;
      res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${total}`);
      res.setHeader('Content-Length', String(chunkLen));
      logRequest(
        method,
        parsedUrl.pathname,
        206,
        `bytes=${range.start}-${range.end} (${chunkLen} B)${ext === '.pack' ? ' [PACK]' : ''}`
      );
      if (method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath, { start: range.start, end: range.end });
      stream.on('error', () => {
        if (!res.headersSent) res.statusCode = 500;
        res.end();
      });
      stream.pipe(res);
      return;
    }

    res.statusCode = 200;
    res.setHeader('Content-Length', String(total));
    logRequest(method, parsedUrl.pathname, 200, `(${total} B)`);
    if (method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
    stream.pipe(res);
  });
});

const port = parsePort(process.argv.slice(2));
server.listen(port, '127.0.0.1', () => {
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  process.stdout.write(
    `civ3-wasm server listening on http://127.0.0.1:${actualPort}\n` +
      `  /        -> ${ROOTS.web}\n` +
      `  /assets/ -> ${ROOTS.assets}\n` +
      `  /build/  -> ${ROOTS.build}\n`
  );
});
