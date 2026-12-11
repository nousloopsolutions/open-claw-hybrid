const http = require('http');

function safeParseBody(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function sendJson(res, status, payload, headers = {}) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  for (const [k, v] of Object.entries(headers)) {
    res.setHeader(k, v);
  }
  res.end(JSON.stringify(payload));
}

function createFakeOllamaServer(initialOptions = {}) {
  const quiet = Boolean(initialOptions.quiet);
  let defaultFault = initialOptions.fault ? { ...initialOptions.fault } : { mode: 'ok' };
  let faultQueue = [];
  let chatCount = 0;
  const requests = [];
  const sockets = new Set();
  const timers = new Set();

  function trackTimer(timer) {
    timers.add(timer);
    return timer;
  }

  function clearAllTimers() {
    for (const t of timers) clearTimeout(t);
    timers.clear();
  }

  function nextSpec(urlObj) {
    const modeQuery = urlObj.searchParams.get('fault');
    if (modeQuery) {
      return { mode: modeQuery };
    }
    if (faultQueue.length > 0) {
      return faultQueue.shift();
    }
    return defaultFault;
  }

  function respondOk(pathname, parsedBody, res, spec = {}) {
    if (pathname === '/api/tags') {
      const models = spec.models ?? [{ name: 'fake-reasoner:8b' }];
      sendJson(res, 200, { models }, spec.headers);
      return;
    }
    if (pathname === '/v1/models' || pathname === '/models') {
      const data = spec.data ?? [{ id: 'fake-reasoner:8b' }];
      sendJson(res, 200, { data }, spec.headers);
      return;
    }
    if (pathname === '/api/chat') {
      chatCount++;
      if (!quiet) {
        console.log(`[fake-ollama] chat request #${chatCount} model=${parsedBody && parsedBody.model}`);
      }
      const defaultMsg =
        chatCount === 1
          ? {
              role: 'assistant',
              content: 'UI round-trip confirmed: your message reached the model backend.',
              thinking: 'verifying renderer->main->provider path',
            }
          : { role: 'assistant', content: 'Second turn also OK.' };
      const payload = spec.payload !== undefined ? spec.payload : { message: spec.message ?? defaultMsg, done: true };
      sendJson(res, 200, payload, spec.headers);
      return;
    }
    if (pathname === '/v1/chat/completions' || pathname === '/chat/completions') {
      chatCount++;
      const defaultMsg = {
        role: 'assistant',
        content: `OpenAI compat turn #${chatCount} OK.`,
      };
      const payload =
        spec.payload !== undefined ? spec.payload : { choices: [{ message: spec.message ?? defaultMsg }] };
      sendJson(res, 200, payload, spec.headers);
      return;
    }
    res.statusCode = 404;
    res.end();
  }

  function executeSpec(spec, pathname, parsedBody, req, res) {
    const mode = spec && spec.mode ? spec.mode : 'ok';

    if (mode === 'delay') {
      const delayMs = spec.delayMs ?? 200;
      const timer = trackTimer(
        setTimeout(() => {
          timers.delete(timer);
          if (!res.destroyed && !res.writableEnded) {
            executeSpec(spec.then || { mode: 'ok' }, pathname, parsedBody, req, res);
          }
        }, delayMs)
      );
      res.on('close', () => {
        clearTimeout(timer);
        timers.delete(timer);
      });
      return;
    }

    if (mode === 'stall') {
      // Intentionally do not write headers or end response.
      return;
    }

    if (mode === 'stall-body') {
      res.statusCode = spec.status || 200;
      res.setHeader('Content-Type', spec.contentType || 'application/json');
      res.write(spec.partial || '{"message":{"role":"assistant","content":"partial');
      return;
    }

    if (mode === 'raw' || mode === 'malformed-json') {
      res.statusCode = spec.status || 200;
      res.setHeader('Content-Type', spec.contentType || 'application/json');
      if (spec.headers) {
        for (const [k, v] of Object.entries(spec.headers)) res.setHeader(k, v);
      }
      res.end(spec.body !== undefined ? spec.body : '{"message":{"role":"assistant","content":');
      return;
    }

    if (mode === 'null-body') {
      res.statusCode = spec.status || 200;
      res.setHeader('Content-Type', 'application/json');
      res.end('null');
      return;
    }

    if (mode === 'malformed-ndjson') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/x-ndjson');
      const firstChunk =
        spec.firstChunk || '{"message":{"role":"assistant","content":"chunk1"},"done":false}\n';
      const secondChunk =
        spec.secondChunk !== undefined ? spec.secondChunk : '{"message":{"role":"assistant",';
      res.write(firstChunk);
      const timer = trackTimer(
        setTimeout(() => {
          timers.delete(timer);
          if (res.destroyed || res.writableEnded) return;
          if (secondChunk) res.write(secondChunk);
          if (spec.destroy) {
            res.destroy();
          } else {
            res.end();
          }
        }, spec.chunkDelayMs ?? 15)
      );
      res.on('close', () => {
        clearTimeout(timer);
        timers.delete(timer);
      });
      return;
    }

    if (mode === 'truncated-stream') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      if (spec.contentLength) {
        res.setHeader('Content-Length', String(spec.contentLength));
      }
      res.write(spec.partial || '{"message":{"role":"assistant","content":"trunc');
      const timer = trackTimer(
        setTimeout(() => {
          timers.delete(timer);
          if (!res.destroyed) res.destroy();
        }, spec.delayMs ?? 10)
      );
      res.on('close', () => {
        clearTimeout(timer);
        timers.delete(timer);
      });
      return;
    }

    if (mode === 'http-error') {
      res.statusCode = spec.status || 500;
      res.setHeader('Content-Type', spec.contentType || 'text/plain');
      if (spec.headers) {
        for (const [k, v] of Object.entries(spec.headers)) res.setHeader(k, v);
      }
      if (spec.endless) {
        res.write(spec.prefix || 'boom-prefix:');
        const iv = setInterval(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.write('E'.repeat(16384));
          } else {
            clearInterval(iv);
          }
        }, 5);
        res.on('close', () => clearInterval(iv));
        return;
      }
      res.end(spec.body !== undefined ? spec.body : `HTTP error ${res.statusCode}`);
      return;
    }

    if (mode === 'huge-body') {
      const targetBytes = spec.bytes ?? 17 * 1024 * 1024;
      const bigText = 'X'.repeat(targetBytes);
      let payload;
      if (pathname === '/api/tags') {
        payload = JSON.stringify({ models: [{ name: bigText }] });
      } else if (pathname === '/v1/models' || pathname === '/models') {
        payload = JSON.stringify({ data: [{ id: bigText }] });
      } else if (pathname === '/v1/chat/completions' || pathname === '/chat/completions') {
        payload = JSON.stringify({ choices: [{ message: { role: 'assistant', content: bigText } }] });
      } else {
        payload = JSON.stringify({ message: { role: 'assistant', content: bigText }, done: true });
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      if (spec.chunked) {
        const chunkSize = 256 * 1024;
        let offset = 0;
        const writeMore = () => {
          while (offset < payload.length && !res.destroyed) {
            const slice = payload.slice(offset, offset + chunkSize);
            offset += chunkSize;
            if (!res.write(slice)) {
              res.once('drain', writeMore);
              return;
            }
          }
          if (!res.destroyed && !res.writableEnded) res.end();
        };
        writeMore();
      } else {
        res.setHeader('Content-Length', String(Buffer.byteLength(payload, 'utf8')));
        res.end(payload);
      }
      return;
    }

    if (mode === 'tool-unsupported') {
      const hasTools = Array.isArray(parsedBody && parsedBody.tools) && parsedBody.tools.length > 0;
      if (hasTools) {
        res.statusCode = spec.status || 400;
        res.setHeader('Content-Type', 'text/plain');
        if (spec.headers) {
          for (const [k, v] of Object.entries(spec.headers)) res.setHeader(k, v);
        }
        res.end(spec.body !== undefined ? spec.body : 'tools are not supported by this model');
        return;
      }
      executeSpec(spec.fallback || { mode: 'ok' }, pathname, parsedBody, req, res);
      return;
    }

    respondOk(pathname, parsedBody, res, spec);
  }

  const server = http.createServer((req, res) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsedBody = body ? safeParseBody(body) : undefined;

      if (pathname === '/__control' && req.method === 'POST') {
        if (!parsedBody || typeof parsedBody !== 'object') {
          sendJson(res, 400, { error: 'invalid control payload' });
          return;
        }
        if (parsedBody.action === 'reset') {
          controller.reset();
        } else if (parsedBody.action === 'enqueue' && Array.isArray(parsedBody.specs)) {
          controller.enqueueFault(...parsedBody.specs);
        } else {
          controller.setFault(parsedBody);
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      const knownPaths = new Set([
        '/api/tags',
        '/api/chat',
        '/v1/models',
        '/models',
        '/v1/chat/completions',
        '/chat/completions',
      ]);
      if (!knownPaths.has(pathname)) {
        res.statusCode = 404;
        res.end();
        return;
      }

      requests.push({
        method: req.method,
        path: pathname,
        headers: { ...req.headers },
        body,
        parsedBody,
      });

      const spec = nextSpec(urlObj);
      executeSpec(spec, pathname, parsedBody, req, res);
    });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  const controller = {
    server,
    requests,
    setFault(spec) {
      defaultFault = spec ? { ...spec } : { mode: 'ok' };
    },
    enqueueFault(...specs) {
      faultQueue.push(...specs);
    },
    reset() {
      defaultFault = { mode: 'ok' };
      faultQueue = [];
      chatCount = 0;
      requests.length = 0;
      clearAllTimers();
    },
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const addr = server.address();
          resolve({ port: addr.port, host, url: `http://${host}:${addr.port}` });
        });
      });
    },
    close() {
      clearAllTimers();
      for (const s of sockets) {
        s.destroy();
      }
      return new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      });
    },
  };

  return controller;
}

async function startFakeOllamaServer(options = {}) {
  const controller = createFakeOllamaServer(options);
  const info = await controller.listen(options.port ?? 0, options.host ?? '127.0.0.1');
  return { ...controller, ...info };
}

if (require.main === module) {
  let initialFault = { mode: 'ok' };
  if (process.env.FAKE_OLLAMA_FAULT) {
    const parsed = safeParseBody(process.env.FAKE_OLLAMA_FAULT);
    initialFault = parsed && typeof parsed === 'object' ? parsed : { mode: process.env.FAKE_OLLAMA_FAULT };
  }
  const port = Number(process.env.FAKE_OLLAMA_PORT || 11434);
  const host = process.env.FAKE_OLLAMA_HOST || '127.0.0.1';
  const instance = createFakeOllamaServer({ fault: initialFault, quiet: false });
  instance.listen(port, host).then(() => {
    console.log(`[fake-ollama] listening on ${port}`);
  });
}

module.exports = {
  createFakeOllamaServer,
  startFakeOllamaServer,
};
