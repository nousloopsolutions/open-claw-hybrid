const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { OllamaProvider } = require('./dist/main/providers/ollama.js');
const { OpenAICompatProvider } = require('./dist/main/providers/openai.js');
const { AgentRunner } = require('./dist/main/agent/runner.js');

const unhandledRejections = [];
process.on('unhandledRejection', (reason) => {
  unhandledRejections.push(reason);
});

function listenEphemeral(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
  });
}

class TestHarnessTimeoutError extends Error {}

function failAfter(ms, label) {
  let timer;
  const p = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new TestHarnessTimeoutError(`Timed out waiting for ${label} within ${ms}ms`)), ms);
  });
  return { promise: p, clear: () => clearTimeout(timer) };
}

async function runWithTimeout(label, ms, fn) {
  const guard = failAfter(ms, label);
  try {
    return await Promise.race([fn(), guard.promise]);
  } finally {
    guard.clear();
  }
}

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL: ${name} -> ${err && err.stack ? err.stack : err}`);
  }
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermesclaw-err-test-'));

  try {
    // 1. OllamaProvider.listModels() missing timeout
    await test('OllamaProvider.listModels times out on stalled server', async () => {
      const sockets = new Set();
      const server = http.createServer((_req, _res) => {
        // Intentionally never respond
      });
      server.on('connection', (s) => {
        sockets.add(s);
        s.on('close', () => sockets.delete(s));
      });
      const port = await listenEphemeral(server);
      try {
        const provider = new OllamaProvider(`http://127.0.0.1:${port}`, 'm', 0, false, { listTimeoutMs: 120 });
        await assert.rejects(
          () => runWithTimeout('OllamaProvider.listModels timeout', 600, () => provider.listModels()),
          /Cannot reach Ollama/
        );
      } finally {
        for (const s of sockets) s.destroy();
        await closeServer(server);
      }
    });

    // 2. OllamaProvider.chat() missing timeout when signal omitted
    await test('OllamaProvider.chat times out on stalled server when signal is omitted', async () => {
      const sockets = new Set();
      const server = http.createServer((_req, _res) => {
        // Intentionally never respond
      });
      server.on('connection', (s) => {
        sockets.add(s);
        s.on('close', () => sockets.delete(s));
      });
      const port = await listenEphemeral(server);
      try {
        const provider = new OllamaProvider(`http://127.0.0.1:${port}`, 'm', 0, false, { chatTimeoutMs: 120 });
        await assert.rejects(
          () => runWithTimeout('OllamaProvider.chat timeout', 600, () => provider.chat([{ role: 'user', content: 'hi' }], [])),
          (err) => err instanceof Error && !(err instanceof TestHarnessTimeoutError) && /timed out|abort/i.test(err.message)
        );
      } finally {
        for (const s of sockets) s.destroy();
        await closeServer(server);
      }
    });

    // 3. OpenAICompatProvider.listModels() missing timeout
    await test('OpenAICompatProvider.listModels times out and returns [] on stalled server', async () => {
      const sockets = new Set();
      const server = http.createServer((_req, _res) => {
        // Intentionally never respond
      });
      server.on('connection', (s) => {
        sockets.add(s);
        s.on('close', () => sockets.delete(s));
      });
      const port = await listenEphemeral(server);
      try {
        const provider = new OpenAICompatProvider(`http://127.0.0.1:${port}/v1`, '', 'm', 0, false, { listTimeoutMs: 120 });
        const models = await runWithTimeout('OpenAICompatProvider.listModels timeout', 600, () => provider.listModels());
        assert.deepStrictEqual(models, []);
      } finally {
        for (const s of sockets) s.destroy();
        await closeServer(server);
      }
    });

    // 4. OpenAICompatProvider.chat() missing timeout (including tool-fallback retry)
    await test('OpenAICompatProvider.chat times out on stalled server (retry path)', async () => {
      let attempt = 0;
      const sockets = new Set();
      const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          attempt++;
          if (attempt === 1) {
            res.statusCode = 400;
            res.end('tools are not supported by this model');
          }
          // Second attempt intentionally hangs
        });
      });
      server.on('connection', (s) => {
        sockets.add(s);
        s.on('close', () => sockets.delete(s));
      });
      const port = await listenEphemeral(server);
      try {
        const provider = new OpenAICompatProvider(`http://127.0.0.1:${port}/v1`, '', 'm', 0, false, { chatTimeoutMs: 150 });
        const tools = [{ name: 't', description: 't', parameters: { type: 'object', properties: {} }, danger: 'safe' }];
        await assert.rejects(
          () => runWithTimeout('OpenAICompatProvider.chat retry timeout', 700, () => provider.chat([{ role: 'user', content: 'hi' }], tools)),
          (err) => err instanceof Error && !(err instanceof TestHarnessTimeoutError) && /timed out|abort/i.test(err.message)
        );
        assert.strictEqual(attempt, 2);
      } finally {
        for (const s of sockets) s.destroy();
        await closeServer(server);
      }
    });

    // 5. OllamaProvider.chat() unbounded response buffer
    await test('OllamaProvider.chat rejects oversized response body', async () => {
      const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          const bigContent = 'A'.repeat(17 * 1024 * 1024);
          const payload = JSON.stringify({ message: { role: 'assistant', content: bigContent } });
          res.setHeader('Content-Type', 'application/json');
          res.end(payload);
        });
      });
      const port = await listenEphemeral(server);
      try {
        const provider = new OllamaProvider(`http://127.0.0.1:${port}`, 'm', 0, false);
        await assert.rejects(
          () => provider.chat([{ role: 'user', content: 'hi' }], []),
          /too large|limit|exceeded/i
        );
      } finally {
        await closeServer(server);
      }
    });

    // 6. OpenAICompatProvider.chat() unbounded response buffer
    await test('OpenAICompatProvider.chat rejects oversized response body', async () => {
      const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          const bigContent = 'B'.repeat(17 * 1024 * 1024);
          const payload = JSON.stringify({ choices: [{ message: { role: 'assistant', content: bigContent } }] });
          res.setHeader('Content-Type', 'application/json');
          res.end(payload);
        });
      });
      const port = await listenEphemeral(server);
      try {
        const provider = new OpenAICompatProvider(`http://127.0.0.1:${port}/v1`, '', 'm', 0, false);
        await assert.rejects(
          () => provider.chat([{ role: 'user', content: 'hi' }], []),
          /too large|limit|exceeded/i
        );
      } finally {
        await closeServer(server);
      }
    });

    // 7. Unbounded error response stream in errorText() / tool fallback
    await test('Providers cap error body buffering on endless HTTP 500 stream', async () => {
      const sockets = new Set();
      const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'text/plain');
          res.write('boom-prefix:');
          const iv = setInterval(() => {
            if (!res.destroyed) {
              res.write('E'.repeat(16384));
            }
          }, 5);
          res.on('close', () => clearInterval(iv));
        });
      });
      server.on('connection', (s) => {
        sockets.add(s);
        s.on('close', () => sockets.delete(s));
      });
      const port = await listenEphemeral(server);
      try {
        const ollama = new OllamaProvider(`http://127.0.0.1:${port}`, 'm', 0, false);
        await assert.rejects(
          () => runWithTimeout('Ollama unbounded error stream', 800, () => ollama.chat([{ role: 'user', content: 'hi' }], [])),
          /HTTP 500.*boom-prefix:/
        );

        const openai = new OpenAICompatProvider(`http://127.0.0.1:${port}/v1`, '', 'm', 0, false);
        const tools = [{ name: 't', description: 't', parameters: { type: 'object', properties: {} }, danger: 'safe' }];
        await assert.rejects(
          () => runWithTimeout('OpenAI unbounded error stream', 800, () => openai.chat([{ role: 'user', content: 'hi' }], tools)),
          /HTTP 500.*boom-prefix:/
        );
      } finally {
        for (const s of sockets) s.destroy();
        await closeServer(server);
      }
    });

    // 8a. AgentRunner caps oversized tool output in history
    await test('AgentRunner caps oversized tool output stored in history', async () => {
      const largeFile = path.join(tmpDir, 'large.txt');
      fs.writeFileSync(largeFile, 'Z'.repeat(200000), 'utf8');

      let stepCall = 0;
      const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          stepCall++;
          const message =
            stepCall === 1
              ? {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'rf1',
                      type: 'function',
                      function: { name: 'read_file', arguments: JSON.stringify({ path: largeFile, max_bytes: 200000 }) },
                    },
                  ],
                }
              : { role: 'assistant', content: 'ok' };
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ choices: [{ message }] }));
        });
      });
      const port = await listenEphemeral(server);

      try {
        const settings = {
          providerId: 'openai',
          ollamaUrl: '',
          openaiBaseUrl: `http://127.0.0.1:${port}/v1`,
          apiKey: '',
          model: 'm',
          temperature: 0,
          maxSteps: 5,
          approvalMode: 'auto',
          thinking: false,
        };
        const runner = new AgentRunner({
          sessionId: 'tool-cap-test',
          getSettings: () => settings,
          emit: () => {},
          screenshotDir: tmpDir,
        });
        await runner.turn('read huge file');
        const toolHistoryMsg = runner.history.find((m) => m.role === 'tool' && m.name === 'read_file');
        assert.ok(toolHistoryMsg, 'tool message should exist in history');
        assert.ok(
          toolHistoryMsg.content.length <= 70000,
          `expected bounded tool output in history, got ${toolHistoryMsg.content.length} chars`
        );
      } finally {
        await closeServer(server);
      }
    });

    // 8b. AgentRunner bounds history message count across turns
    await test('AgentRunner bounds total history message count across turns', async () => {
      const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
        });
      });
      const port = await listenEphemeral(server);

      try {
        const settings = {
          providerId: 'openai',
          ollamaUrl: '',
          openaiBaseUrl: `http://127.0.0.1:${port}/v1`,
          apiKey: '',
          model: 'm',
          temperature: 0,
          maxSteps: 5,
          approvalMode: 'auto',
          thinking: false,
        };
        const runner = new AgentRunner({
          sessionId: 'history-cap-test',
          getSettings: () => settings,
          emit: () => {},
          screenshotDir: tmpDir,
        });
        for (let i = 0; i < 120; i++) {
          await runner.turn(`msg ${i}`);
        }
        assert.ok(
          runner.history.length <= 200,
          `expected bounded runner.history length <= 200, got ${runner.history.length}`
        );
      } finally {
        await closeServer(server);
      }
    });

    // 9a. AgentRunner recovers running state if emit throws synchronously
    await test('AgentRunner resets isRunning if emit throws on initial running status', async () => {
      const settings = {
        providerId: 'openai',
        ollamaUrl: '',
        openaiBaseUrl: 'http://127.0.0.1:1/v1',
        apiKey: '',
        model: 'm',
        temperature: 0,
        maxSteps: 5,
        approvalMode: 'confirm',
        thinking: false,
      };
      const brokenEmitRunner = new AgentRunner({
        sessionId: 'emit-throw',
        getSettings: () => settings,
        emit: (ev) => {
          if (ev.type === 'status' && ev.status === 'running') {
            throw new Error('renderer gone');
          }
        },
        screenshotDir: tmpDir,
      });
      await brokenEmitRunner.turn('hi').catch(() => {});
      assert.strictEqual(brokenEmitRunner.isRunning, false, 'isRunning must reset to false even if emit throws');
    });

    // 9b. AgentRunner clears approval timeout timer on resolveApproval and stops remaining tool calls on stop()
    await test('AgentRunner clears approval timer on resolveApproval and halts remaining tools on stop()', async () => {
      let calls = 0;
      const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          calls++;
          const message =
            calls === 1
              ? {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    { id: 'c1', type: 'function', function: { name: 'shell', arguments: '{"command":"echo one"}' } },
                    { id: 'c2', type: 'function', function: { name: 'shell', arguments: '{"command":"echo two"}' } },
                  ],
                }
              : { role: 'assistant', content: 'done' };
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ choices: [{ message }] }));
        });
      });
      const port = await listenEphemeral(server);

      try {
        const settings = {
          providerId: 'openai',
          ollamaUrl: '',
          openaiBaseUrl: `http://127.0.0.1:${port}/v1`,
          apiKey: '',
          model: 'm',
          temperature: 0,
          maxSteps: 5,
          approvalMode: 'confirm',
          thinking: false,
        };
        const timersBefore = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
        const executedTools = [];
        let runner;
        runner = new AgentRunner({
          sessionId: 'timer-stop',
          getSettings: () => settings,
          emit: (ev) => {
            if (ev.type === 'approval-request') {
              setTimeout(() => {
                runner.resolveApproval(ev.approval.id, false);
                runner.stop();
              }, 20);
            }
            if (ev.type === 'tool-result') {
              executedTools.push(ev.callId);
            }
          },
          screenshotDir: tmpDir,
        });
        await runner.turn('run two tools');
        const timersAfter = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
        assert.strictEqual(timersAfter, timersBefore, `expected no leaked Timeout resources (before=${timersBefore}, after=${timersAfter})`);
        assert.deepStrictEqual(executedTools, ['c1'], 'stop() should prevent c2 from executing after c1');
      } finally {
        await closeServer(server);
      }
    });

    assert.strictEqual(unhandledRejections.length, 0, `Unhandled rejections occurred: ${unhandledRejections}`);
    console.log(`\nSUMMARY: ${passed} passed, ${failed} failed, unhandledRejections=${unhandledRejections.length}`);
    process.exit(failed === 0 ? 0 : 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
