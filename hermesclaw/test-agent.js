const http = require('http');
const { AgentRunner } = require('./dist/main/agent/runner.js');

let calls = 0;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    calls++;
    const parsed = JSON.parse(body);
    const last = parsed.messages[parsed.messages.length - 1];
    let message;
    if (calls === 1) {
      message = {
        role: 'assistant',
        content: 'Running echo.',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'shell', arguments: '{"command":"echo hi"}' } }],
      };
    } else {
      if (!last || last.role !== 'tool') {
        res.statusCode = 500;
        res.end('expected tool result');
        return;
      }
      message = {
        role: 'assistant',
        content: '',
        reasoning_content: 'task complete',
        tool_calls: [{ id: 'c2', type: 'function', function: { name: 'task_done', arguments: '{"summary":"echoed hi"}' } }],
      };
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
});

server.listen(11500, async () => {
  const settings = {
    providerId: 'openai',
    ollamaUrl: 'http://127.0.0.1:11434',
    openaiBaseUrl: 'http://127.0.0.1:11500/v1',
    apiKey: '',
    model: 'test-model',
    temperature: 0,
    maxSteps: 5,
    approvalMode: 'auto',
    thinking: false,
  };
  const events = [];
  const runner = new AgentRunner({
    sessionId: 't1',
    getSettings: () => settings,
    emit: (ev) => events.push(ev),
    screenshotDir: '/tmp/kilo/shots',
  });
  await runner.turn('run echo');
  const names = events.map((e) => e.type).join(',');
  console.log('events:', names);
  const toolResult = events.find((e) => e.type === 'tool-result' && e.name === 'shell');
  const done = events.find((e) => e.type === 'status' && e.status === 'done');
  console.log('shell output:', toolResult && toolResult.result.output.trim());
  console.log('done detail:', done && done.detail);
  const pass =
    /step/.test(names) &&
    toolResult &&
    toolResult.result.ok &&
    /hi/.test(toolResult.result.output) &&
    done &&
    done.detail === 'echoed hi';
  server.close();
  process.exit(pass ? 0 : 1);
});
