const http = require('http');
const { OllamaProvider } = require('./dist/main/providers/ollama.js');

let chatCalls = 0;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.url === '/api/tags') {
      res.end(JSON.stringify({ models: [{ name: 'qwen3:8b' }, { name: 'llama4:latest' }] }));
    } else if (req.url === '/api/chat') {
      chatCalls++;
      const parsed = JSON.parse(body);
      if (!parsed.messages || !parsed.messages.length) {
        res.statusCode = 400;
        res.end('bad request');
        return;
      }
      const payload =
        chatCalls === 1
          ? {
              message: {
                role: 'assistant',
                content: '',
                thinking: 'I should take a screenshot first.',
                tool_calls: [{ function: { name: 'screenshot', arguments: {} } }],
              },
            }
          : { message: { role: 'assistant', content: 'All done.', thinking: '' } };
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(payload));
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
});

server.listen(11499, async () => {
  const p = new OllamaProvider('http://127.0.0.1:11499', 'qwen3:8b', 0.5, true);
  const models = await p.listModels();
  console.log('models:', JSON.stringify(models));
  const r1 = await p.chat([{ role: 'user', content: 'look at my screen' }], [
    { name: 'screenshot', description: 'x', parameters: { type: 'object', properties: {} }, danger: 'safe' },
  ]);
  console.log('r1:', JSON.stringify(r1));
  const r2 = await p.chat(
    [
      { role: 'user', content: 'look at my screen' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'a1', name: 'screenshot', arguments: {} }] },
      { role: 'tool', toolCallId: 'a1', name: 'screenshot', content: 'shot saved', images: ['QUJD'] },
    ],
    []
  );
  console.log('r2:', JSON.stringify(r2));
  server.close();
  process.exit(r1.toolCalls[0].name === 'screenshot' && r2.content === 'All done.' ? 0 : 1);
});
