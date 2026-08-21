const http = require('http');
const { AgentRunner } = require('./dist/main/agent/runner.js');

let calls = 0;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    calls++;
    const message =
      calls === 1
        ? {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'c1', type: 'function', function: { name: 'shell', arguments: '{"command":"echo gated"}' } }],
          }
        : { role: 'assistant', content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'task_done', arguments: '{"summary":"ok"}' } }] };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
});

server.listen(11501, async () => {
  const settings = {
    providerId: 'openai',
    ollamaUrl: '',
    openaiBaseUrl: 'http://127.0.0.1:11501/v1',
    apiKey: '',
    model: 'm',
    temperature: 0,
    maxSteps: 5,
    approvalMode: 'confirm',
    thinking: false,
  };
  const events = [];
  const runner = new AgentRunner({
    sessionId: 't2',
    getSettings: () => settings,
    emit: (ev) => {
      events.push(ev);
      if (ev.type === 'approval-request') {
        setTimeout(() => runner.resolveApproval(ev.approval.id, true), 50);
      }
    },
    screenshotDir: '/tmp/kilo/shots',
  });
  await runner.turn('run gated echo');
  const req = events.find((e) => e.type === 'approval-request');
  const tr = events.find((e) => e.type === 'tool-result' && e.name === 'shell');
  const pass = req && tr && tr.result.ok && /gated/.test(tr.result.output);
  console.log('approval raised:', !!req, '| executed after approve:', !!(tr && tr.result.ok));
  server.close();
  process.exit(pass ? 0 : 1);
});
