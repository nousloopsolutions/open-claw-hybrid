const http = require('http');

let chatCount = 0;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.url === '/api/tags') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ models: [{ name: 'fake-reasoner:8b' }] }));
      return;
    }
    if (req.url === '/api/chat') {
      chatCount++;
      console.log(`[fake-ollama] chat request #${chatCount} model=${JSON.parse(body).model}`);
      const message =
        chatCount === 1
          ? { role: 'assistant', content: 'UI round-trip confirmed: your message reached the model backend.', thinking: 'verifying renderer->main->provider path' }
          : { role: 'assistant', content: 'Second turn also OK.' };
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ message, done: true }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
});

server.listen(11434, '127.0.0.1', () => console.log('[fake-ollama] listening on 11434'));
if (false) setTimeout(() => {
  console.log(`[fake-ollama] total chat requests: ${chatCount}`);
  process.exit(0);
}, 120000);
