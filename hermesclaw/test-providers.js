const assert = require('assert');
const { getEventListeners } = require('events');
const os = require('os');
const path = require('path');

const { startFakeOllamaServer } = require('./fake-ollama.js');
const { OllamaProvider } = require('./dist/main/providers/ollama.js');
const { OpenAICompatProvider } = require('./dist/main/providers/openai.js');
const { AgentRunner } = require('./dist/main/agent/runner.js');

const unhandledRejections = [];
process.on('unhandledRejection', (reason) => {
  unhandledRejections.push(reason);
});

class TestHarnessTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TestHarnessTimeoutError';
  }
}

async function runWithTimeout(label, ms, fn) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new TestHarnessTimeoutError(`Test harness timed out waiting for ${label} after ${ms}ms`)),
      ms
    );
  });
  try {
    return await Promise.race([fn(), guard]);
  } finally {
    clearTimeout(timer);
  }
}

const SAMPLE_TOOLS = [
  {
    name: 'echo',
    description: 'Echo text',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    danger: 'safe',
  },
];

let passed = 0;
let failed = 0;

async function test(name, fn) {
  const srv = await startFakeOllamaServer({ quiet: true });
  try {
    await fn(srv);
    passed++;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed++;
    const detail = err && err.stack ? err.stack : String(err);
    console.error(`FAIL: ${name}\n  ${detail}`);
  } finally {
    await srv.close();
  }
}

async function main() {
  // --- A. Network timeouts & AbortSignal cleanup ---
  await test('OllamaProvider.listModels times out on stalled /api/tags', async (srv) => {
    srv.setFault({ mode: 'stall' });
    const p = new OllamaProvider(srv.url, 'm', 0, false, { listTimeoutMs: 100, retryDelayMs: 15 });
    await assert.rejects(
      () => runWithTimeout('OllamaProvider.listModels', 600, () => p.listModels()),
      (err) =>
        err instanceof Error &&
        !(err instanceof TestHarnessTimeoutError) &&
        /Cannot reach Ollama/i.test(err.message) &&
        /timed out|abort/i.test(err.message)
    );
  });

  await test('OllamaProvider.chat times out when signal is omitted on stalled headers', async (srv) => {
    srv.setFault({ mode: 'stall' });
    const p = new OllamaProvider(srv.url, 'm', 0, false, { chatTimeoutMs: 120, retryDelayMs: 15 });
    await assert.rejects(
      () => runWithTimeout('OllamaProvider.chat', 600, () => p.chat([{ role: 'user', content: 'hi' }], [])),
      (err) =>
        err instanceof Error &&
        !(err instanceof TestHarnessTimeoutError) &&
        /timed out|abort/i.test(err.message)
    );
  });

  await test('OllamaProvider.chat times out on mid-body stalled stream when signal is omitted', async (srv) => {
    srv.setFault({ mode: 'stall-body' });
    const p = new OllamaProvider(srv.url, 'm', 0, false, { chatTimeoutMs: 120, retryDelayMs: 15 });
    await assert.rejects(
      () => runWithTimeout('OllamaProvider.chat stall-body', 600, () => p.chat([{ role: 'user', content: 'hi' }], [])),
      (err) =>
        err instanceof Error &&
        !(err instanceof TestHarnessTimeoutError) &&
        /timed out|abort/i.test(err.message)
    );
  });

  await test('OpenAICompatProvider.listModels times out and returns [] on stalled /v1/models', async (srv) => {
    srv.setFault({ mode: 'stall' });
    const p = new OpenAICompatProvider(`${srv.url}/v1`, '', 'm', 0, false, { listTimeoutMs: 100, retryDelayMs: 15 });
    const models = await runWithTimeout('OpenAICompatProvider.listModels', 600, () => p.listModels());
    assert.deepStrictEqual(models, []);
  });

  await test('OpenAICompatProvider.chat times out when signal is omitted on stalled server', async (srv) => {
    srv.setFault({ mode: 'stall' });
    const p = new OpenAICompatProvider(`${srv.url}/v1`, '', 'm', 0, false, { chatTimeoutMs: 120, retryDelayMs: 15 });
    await assert.rejects(
      () => runWithTimeout('OpenAICompatProvider.chat', 600, () => p.chat([{ role: 'user', content: 'hi' }], [])),
      (err) =>
        err instanceof Error &&
        !(err instanceof TestHarnessTimeoutError) &&
        /timed out|abort/i.test(err.message)
    );
  });

  await test('OpenAICompatProvider.chat times out on tool-fallback retry when retry stalls', async (srv) => {
    srv.setFault({ mode: 'tool-unsupported', fallback: { mode: 'stall' } });
    const p = new OpenAICompatProvider(`${srv.url}/v1`, '', 'm', 0, false, { chatTimeoutMs: 140, retryDelayMs: 15 });
    await assert.rejects(
      () =>
        runWithTimeout('OpenAICompatProvider.chat tool-fallback stall', 700, () =>
          p.chat([{ role: 'user', content: 'hi' }], SAMPLE_TOOLS)
        ),
      (err) =>
        err instanceof Error &&
        !(err instanceof TestHarnessTimeoutError) &&
        /timed out|abort/i.test(err.message)
    );
    assert.strictEqual(srv.requests.length, 2);
  });

  await test('External AbortSignal propagation, abort mid-flight, pre-aborted signal, and listener cleanup', async (srv) => {
    const ac = new AbortController();
    const ollama = new OllamaProvider(srv.url, 'm', 0, false, { chatTimeoutMs: 2000 });
    const openai = new OpenAICompatProvider(`${srv.url}/v1`, '', 'm', 0, false, { chatTimeoutMs: 2000 });

    const timersBefore = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;

    // Normal calls must remove abort listeners when done
    await ollama.chat([{ role: 'user', content: 'hi' }], [], ac.signal);
    assert.strictEqual(getEventListeners(ac.signal, 'abort').length, 0, 'Ollama must clean up abort listener');

    await openai.chat([{ role: 'user', content: 'hi' }], [], ac.signal);
    assert.strictEqual(getEventListeners(ac.signal, 'abort').length, 0, 'OpenAI must clean up abort listener');

    // Aborting mid-flight cancels promptly before 2000ms timeout
    srv.setFault({ mode: 'stall' });
    const midAbort = new AbortController();
    const midTimer = setTimeout(() => midAbort.abort(new Error('user stopped')), 40);
    try {
      await assert.rejects(
        () => runWithTimeout('mid-flight abort', 500, () => ollama.chat([{ role: 'user', content: 'hi' }], [], midAbort.signal)),
        (err) => err instanceof Error && !(err instanceof TestHarnessTimeoutError)
      );
      assert.strictEqual(getEventListeners(midAbort.signal, 'abort').length, 0, 'listener cleaned up on abort');
    } finally {
      clearTimeout(midTimer);
    }

    // Pre-aborted signal rejects immediately without hanging or hitting the server
    const countBeforePreAborted = srv.requests.length;
    const preAborted = new AbortController();
    preAborted.abort(new Error('already aborted'));
    await assert.rejects(
      () => runWithTimeout('pre-aborted', 300, () => openai.chat([{ role: 'user', content: 'hi' }], [], preAborted.signal)),
      (err) => err instanceof Error && !(err instanceof TestHarnessTimeoutError)
    );
    assert.strictEqual(srv.requests.length, countBeforePreAborted, 'pre-aborted signal should not fire network request');

    const timersAfter = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
    assert.strictEqual(timersAfter, timersBefore, `Timeout handles leaked: before=${timersBefore}, after=${timersAfter}`);
  });

  // --- B. Malformed stream / truncated JSON / invalid JSON / null & non-object payload handling ---
  await test('OllamaProvider.chat rejects cleanly on invalid JSON, truncated JSON, malformed NDJSON, and truncated stream', async (srv) => {
    const p = new OllamaProvider(srv.url, 'm', 0, false, { chatTimeoutMs: 1000 });

    for (const [label, spec] of [
      ['invalid json', { mode: 'raw', body: 'not-json{{{' }],
      ['truncated json', { mode: 'malformed-json' }],
      ['malformed ndjson', { mode: 'malformed-ndjson' }],
      ['truncated stream', { mode: 'truncated-stream', contentLength: 200 }],
    ]) {
      srv.setFault(spec);
      await assert.rejects(
        () => runWithTimeout(label, 700, () => p.chat([{ role: 'user', content: 'hi' }], [])),
        (err) => err instanceof Error && !(err instanceof TestHarnessTimeoutError) && !(err instanceof TypeError),
        `${label} should reject cleanly without TypeError`
      );
    }
  });

  await test('OllamaProvider.chat rejects null and non-object/missing-message JSON payloads without TypeError or silent empty success', async (srv) => {
    const p = new OllamaProvider(srv.url, 'm', 0, false, { chatTimeoutMs: 1000 });

    for (const body of ['null', '[]', '123', '"hello"', '{}', '{"message":null}', '{"message":"bad"}']) {
      srv.setFault({ mode: 'raw', body });
      await assert.rejects(
        () => p.chat([{ role: 'user', content: 'hi' }], []),
        (err) => err instanceof Error && !(err instanceof TypeError),
        `OllamaProvider.chat must reject ${body} cleanly (got TypeError or resolved silently)`
      );
    }
  });

  await test('OllamaProvider.chat sanitizes malformed tool_calls and non-object arguments', async (srv) => {
    const p = new OllamaProvider(srv.url, 'm', 0, false);

    srv.setFault({
      mode: 'ok',
      message: {
        role: 'assistant',
        content: 'ok',
        tool_calls: 'not-an-array',
      },
    });
    const r1 = await p.chat([{ role: 'user', content: 'hi' }], []);
    assert.deepStrictEqual(r1.toolCalls, []);

    srv.setFault({
      mode: 'ok',
      message: {
        role: 'assistant',
        content: 'calling',
        tool_calls: [
          null,
          { function: null },
          { function: { name: 'array_args', arguments: '[1,2,3]' } },
          { function: { name: 'good_args', arguments: '{"a":1}' } },
        ],
      },
    });
    const r2 = await p.chat([{ role: 'user', content: 'hi' }], []);
    assert.strictEqual(r2.toolCalls.length, 2);
    assert.deepStrictEqual(r2.toolCalls[0].arguments, {});
    assert.deepStrictEqual(r2.toolCalls[1].arguments, { a: 1 });
  });

  await test('OllamaProvider.listModels handles null, invalid JSON, and malformed model entries without TypeError', async (srv) => {
    const p = new OllamaProvider(srv.url, 'm', 0, false);

    for (const spec of [
      { mode: 'null-body' },
      { mode: 'raw', body: '[]' },
      { mode: 'raw', body: '{"models":"not-array"}' },
      { mode: 'malformed-json' },
    ]) {
      srv.setFault(spec);
      await assert.rejects(
        () => p.listModels(),
        (err) =>
          err instanceof Error &&
          /Cannot reach Ollama/i.test(err.message) &&
          !/TypeError|Cannot read properties of null/i.test(err.message),
        `Expected clean error without TypeError for ${JSON.stringify(spec)}`
      );
    }

    srv.setFault({ mode: 'ok', models: [null, { name: 123 }, { name: 'qwen3:8b' }] });
    const models = await p.listModels();
    assert.deepStrictEqual(models, ['qwen3:8b']);
  });

  await test('OpenAICompatProvider.chat rejects invalid/truncated JSON, malformed stream, null and non-object payloads without TypeError', async (srv) => {
    const p = new OpenAICompatProvider(`${srv.url}/v1`, '', 'm', 0, false);

    for (const spec of [
      { mode: 'raw', body: 'not-json' },
      { mode: 'malformed-json' },
      { mode: 'malformed-ndjson' },
      { mode: 'truncated-stream', contentLength: 200 },
      { mode: 'null-body' },
      { mode: 'raw', body: '[]' },
      { mode: 'raw', body: '{"choices":"bad"}' },
      { mode: 'raw', body: '{"choices":[{"message":"not-an-object"}]}' },
    ]) {
      srv.setFault(spec);
      await assert.rejects(
        () => runWithTimeout(`OpenAI ${spec.mode}`, 700, () => p.chat([{ role: 'user', content: 'hi' }], [])),
        (err) => err instanceof Error && !(err instanceof TestHarnessTimeoutError) && !(err instanceof TypeError),
        `OpenAICompatProvider.chat failed with TypeError or resolved silently on ${JSON.stringify(spec)}`
      );
    }
  });

  await test('OpenAICompatProvider.chat sanitizes malformed tool_calls and preserves object arguments', async (srv) => {
    const p = new OpenAICompatProvider(`${srv.url}/v1`, '', 'm', 0, false);

    srv.setFault({
      mode: 'ok',
      payload: {
        choices: [{ message: { role: 'assistant', content: 'hi', tool_calls: 'bad' } }],
      },
    });
    const r1 = await p.chat([{ role: 'user', content: 'hi' }], []);
    assert.deepStrictEqual(r1.toolCalls, []);

    srv.setFault({
      mode: 'ok',
      payload: {
        choices: [
          {
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                null,
                { id: 'c0', type: 'function', function: null },
                { id: 'c1', type: 'function', function: { name: 'arr', arguments: '[1,2]' } },
                { id: 'c2', type: 'function', function: { name: 'obj', arguments: { cmd: 'ls' } } },
              ],
            },
          },
        ],
      },
    });
    const r2 = await p.chat([{ role: 'user', content: 'hi' }], []);
    assert.strictEqual(r2.toolCalls.length, 2);
    assert.deepStrictEqual(r2.toolCalls[0].arguments, {});
    assert.deepStrictEqual(r2.toolCalls[1].arguments, { cmd: 'ls' });
  });

  await test('OpenAICompatProvider.listModels handles null/malformed payloads and keeps valid string IDs', async (srv) => {
    const p = new OpenAICompatProvider(`${srv.url}/v1`, '', 'm', 0, false);

    srv.setFault({ mode: 'null-body' });
    assert.deepStrictEqual(await p.listModels(), []);

    srv.setFault({ mode: 'malformed-json' });
    assert.deepStrictEqual(await p.listModels(), []);

    srv.setFault({ mode: 'ok', data: [null, { id: 42 }, { id: 'valid-model' }] });
    assert.deepStrictEqual(await p.listModels(), ['valid-model']);
  });

  // --- C. Bounded reads, non-200 HTTP handling, and retry/fallback ---
  await test('Providers reject oversized 200 response bodies (Content-Length and chunked)', async (srv) => {
    const ollama = new OllamaProvider(srv.url, 'm', 0, false, { chatTimeoutMs: 5000 });
    const openai = new OpenAICompatProvider(`${srv.url}/v1`, '', 'm', 0, false, { chatTimeoutMs: 5000 });

    srv.setFault({ mode: 'huge-body', bytes: 17 * 1024 * 1024, chunked: false });
    await assert.rejects(
      () => ollama.chat([{ role: 'user', content: 'hi' }], []),
      /too large|limit|exceeded/i
    );

    srv.setFault({ mode: 'huge-body', bytes: 17 * 1024 * 1024, chunked: true });
    await assert.rejects(
      () => openai.chat([{ role: 'user', content: 'hi' }], []),
      /too large|limit|exceeded/i
    );
  });

  await test('OpenAICompatProvider.chat preserves HTTP 500 error body when tools are enabled', async (srv) => {
    srv.setFault({ mode: 'http-error', status: 500, body: 'upstream exploded' });
    const p = new OpenAICompatProvider(`${srv.url}/v1`, '', 'm', 0, false);
    await assert.rejects(
      () => p.chat([{ role: 'user', content: 'hi' }], SAMPLE_TOOLS),
      /LLM HTTP 500.*upstream exploded/
    );
    assert.strictEqual(srv.requests.length, 1);
  });

  await test('Providers bound endless HTTP 500 error streams cleanly', async (srv) => {
    srv.setFault({ mode: 'http-error', status: 500, endless: true, prefix: 'boom-prefix:' });
    const ollama = new OllamaProvider(srv.url, 'm', 0, false, { chatTimeoutMs: 2000, listTimeoutMs: 2000 });
    const openai = new OpenAICompatProvider(`${srv.url}/v1`, '', 'm', 0, false, { chatTimeoutMs: 2000 });

    await assert.rejects(
      () => runWithTimeout('Ollama endless 500 listModels', 800, () => ollama.listModels()),
      /HTTP 500.*boom-prefix:/
    );
    await assert.rejects(
      () => runWithTimeout('Ollama endless 500 chat', 800, () => ollama.chat([{ role: 'user', content: 'hi' }], [])),
      /HTTP 500.*boom-prefix:/
    );
    await assert.rejects(
      () => runWithTimeout('OpenAI endless 500 chat', 800, () => openai.chat([{ role: 'user', content: 'hi' }], SAMPLE_TOOLS)),
      /HTTP 500.*boom-prefix:/
    );
  });

  await test('OpenAICompatProvider tool-fallback retry succeeds and remembers toolsBroken, and surfaces failure on retry', async (srv) => {
    const p1 = new OpenAICompatProvider(`${srv.url}/v1`, '', 'm', 0, false);
    srv.setFault({ mode: 'tool-unsupported' });

    const r1 = await p1.chat([{ role: 'user', content: 'hi' }], SAMPLE_TOOLS);
    assert.strictEqual(r1.content, 'OpenAI compat turn #1 OK.');
    assert.strictEqual(srv.requests.length, 2);
    assert.ok(Array.isArray(srv.requests[0].parsedBody.tools));
    assert.strictEqual(srv.requests[1].parsedBody.tools, undefined);

    // Subsequent call remembers toolsBroken and skips tools on first request
    const r2 = await p1.chat([{ role: 'user', content: 'again' }], SAMPLE_TOOLS);
    assert.strictEqual(r2.content, 'OpenAI compat turn #2 OK.');
    assert.strictEqual(srv.requests.length, 3);
    assert.strictEqual(srv.requests[2].parsedBody.tools, undefined);

    // Failure on fallback retry surfaces retry error cleanly
    const p2 = new OpenAICompatProvider(`${srv.url}/v1`, '', 'm', 0, false);
    srv.reset();
    srv.setFault({ mode: 'tool-unsupported', fallback: { mode: 'http-error', status: 500, body: 'fallback failed' } });
    await assert.rejects(
      () => p2.chat([{ role: 'user', content: 'hi' }], SAMPLE_TOOLS),
      /LLM HTTP 500.*fallback failed/
    );
    assert.strictEqual(srv.requests.length, 2);
  });

  await test('OpenAICompatProvider does not permanently break tools on HTTP 429 mentioning "tool" and succeeds on retry', async (srv) => {
    const p = new OpenAICompatProvider(`${srv.url}/v1`, '', 'm', 0, false, { retryDelayMs: 15, maxRetries: 2 });
    srv.enqueueFault(
      { mode: 'http-error', status: 429, body: 'tool call rate limit exceeded' },
      { mode: 'ok' }
    );
    const res = await p.chat([{ role: 'user', content: 'hi' }], SAMPLE_TOOLS);
    assert.strictEqual(res.content, 'OpenAI compat turn #1 OK.');
    assert.strictEqual(srv.requests.length, 2);
    assert.ok(Array.isArray(srv.requests[1].parsedBody.tools), 'tools must remain enabled after 429');
  });

  await test('Transient 429/503 retries succeed and persistent 429 fails boundedly', async (srv) => {
    const ollama = new OllamaProvider(srv.url, 'm', 0, false, { retryDelayMs: 15, maxRetries: 2 });
    srv.enqueueFault(
      { mode: 'http-error', status: 429, body: 'rate limited' },
      { mode: 'http-error', status: 503, body: 'temporarily unavailable' },
      { mode: 'ok' }
    );
    const chatRes = await ollama.chat([{ role: 'user', content: 'hi' }], []);
    assert.match(chatRes.content, /UI round-trip confirmed/);
    assert.strictEqual(srv.requests.length, 3);

    // listModels retries transient 503
    srv.reset();
    srv.enqueueFault({ mode: 'http-error', status: 503, body: 'starting up' }, { mode: 'ok' });
    const models = await ollama.listModels();
    assert.deepStrictEqual(models, ['fake-reasoner:8b']);
    assert.strictEqual(srv.requests.length, 2);

    // OpenAI transient retry
    srv.reset();
    const openai = new OpenAICompatProvider(`${srv.url}/v1`, '', 'm', 0, false, { retryDelayMs: 15, maxRetries: 2 });
    srv.enqueueFault({ mode: 'http-error', status: 429, body: 'slow down' }, { mode: 'ok' });
    const oaRes = await openai.chat([{ role: 'user', content: 'hi' }], []);
    assert.match(oaRes.content, /OpenAI compat turn #1/);
    assert.strictEqual(srv.requests.length, 2);

    // Persistent 429 stops after maxRetries + 1 attempts
    srv.reset();
    srv.setFault({ mode: 'http-error', status: 429, body: 'still limited' });
    await assert.rejects(
      () => ollama.chat([{ role: 'user', content: 'hi' }], []),
      /HTTP 429.*still limited/
    );
    assert.strictEqual(srv.requests.length, 3);

    // Non-retryable 400 fails immediately without retrying
    srv.reset();
    srv.setFault({ mode: 'http-error', status: 400, body: 'bad request' });
    await assert.rejects(
      () => ollama.chat([{ role: 'user', content: 'hi' }], []),
      /HTTP 400.*bad request/
    );
    assert.strictEqual(srv.requests.length, 1);
  });

  await test('Retry-After exceeding remaining timeout fails fast and AbortSignal stops retry delay', async (srv) => {
    const p = new OllamaProvider(srv.url, 'm', 0, false, {
      chatTimeoutMs: 180,
      retryDelayMs: 15,
      maxRetries: 2,
    });
    srv.setFault({
      mode: 'http-error',
      status: 429,
      headers: { 'Retry-After': '3600' },
      body: 'quota exhausted',
    });
    await assert.rejects(
      () => runWithTimeout('large Retry-After', 600, () => p.chat([{ role: 'user', content: 'hi' }], [])),
      (err) => err instanceof Error && !(err instanceof TestHarnessTimeoutError) && /HTTP 429.*quota exhausted/.test(err.message)
    );
    assert.strictEqual(srv.requests.length, 1, 'should not sleep 3600s or retry when Retry-After exceeds budget');

    // AbortSignal during retry delay stops immediately without extra request
    srv.reset();
    const slowRetryProvider = new OllamaProvider(srv.url, 'm', 0, false, {
      chatTimeoutMs: 5000,
      retryDelayMs: 1000,
      maxRetries: 2,
    });
    srv.setFault({ mode: 'http-error', status: 503, body: 'busy' });
    const ac = new AbortController();
    const abortTimer = setTimeout(() => ac.abort(new Error('cancelled during backoff')), 30);
    try {
      await assert.rejects(
        () => runWithTimeout('abort during retry sleep', 400, () => slowRetryProvider.chat([{ role: 'user', content: 'hi' }], [], ac.signal)),
        (err) => err instanceof Error && !(err instanceof TestHarnessTimeoutError)
      );
      assert.strictEqual(srv.requests.length, 1, 'should not issue second request after abort during backoff');
      assert.strictEqual(getEventListeners(ac.signal, 'abort').length, 0);
    } finally {
      clearTimeout(abortTimer);
    }
  });

  // --- D. AgentRunner integration & /__control endpoint ---
  await test('AgentRunner with OllamaProvider via fake-ollama control endpoint handles normal and error turns cleanly', async (srv) => {
    const settings = {
      providerId: 'ollama',
      ollamaUrl: srv.url,
      openaiBaseUrl: `${srv.url}/v1`,
      apiKey: '',
      model: 'fake-reasoner:8b',
      temperature: 0,
      maxSteps: 3,
      approvalMode: 'auto',
      thinking: false,
    };
    const events = [];
    const runner = new AgentRunner({
      sessionId: 'ollama-test',
      getSettings: () => settings,
      emit: (ev) => events.push(ev),
      screenshotDir: path.join(os.tmpdir(), 'hermesclaw-test-shots'),
    });

    await runner.turn('hello');
    assert.strictEqual(runner.isRunning, false);
    assert.ok(events.some((e) => e.type === 'assistant-message' && /UI round-trip confirmed/.test(e.content)));
    assert.ok(events.some((e) => e.type === 'status' && e.status === 'done'));

    // Configure fault via /__control HTTP endpoint
    const ctrlRes = await fetch(`${srv.url}/__control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'malformed-json' }),
    });
    assert.strictEqual(ctrlRes.status, 200);

    events.length = 0;
    await runner.turn('trigger error');
    assert.strictEqual(runner.isRunning, false);
    const errEv = events.find((e) => e.type === 'status' && e.status === 'error');
    assert.ok(errEv, 'expected status=error event on malformed JSON');

    // Reset via /__control
    await fetch(`${srv.url}/__control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'reset' }),
    });
    events.length = 0;
    await runner.turn('recover');
    assert.ok(events.some((e) => e.type === 'status' && e.status === 'done'));
  });

  assert.strictEqual(unhandledRejections.length, 0, `Unhandled rejections: ${unhandledRejections}`);
  console.log(`\nSummary: ${passed}/${passed + failed} provider tests passed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
