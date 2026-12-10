const assert = require('assert');
const cp = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const CLIPBOARD_SECRET = 'CLIPBOARD_SECRET_TOKEN';

// Stub child_process.spawn BEFORE requiring shell/clipboard/tools/runner so
// clipboardRead() is deterministic across macOS/Linux/Windows without xclip/xsel/host clipboard.
const origSpawn = cp.spawn;
cp.spawn = function stubSpawn(cmd, args, opts) {
  const joined = Array.isArray(args) ? args.join(' ') : '';
  if (joined.includes('xclip') || joined.includes('xsel') || joined.includes('Get-Clipboard')) {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    process.nextTick(() => {
      child.stdout.emit('data', Buffer.from(`${CLIPBOARD_SECRET}\n`));
      child.emit('close', 0);
    });
    return child;
  }
  return origSpawn.call(this, cmd, args, opts);
};

const { clipboardRead } = require('./dist/main/desktop/clipboard.js');
const { readFileExcerpt, listDir, searchFiles } = require('./dist/main/desktop/files.js');
const { getToolDef, runTool } = require('./dist/main/desktop/tools.js');
const { AgentRunner } = require('./dist/main/agent/runner.js');

async function runWithMockModel(steps, runnerOpts, userPrompt = 'test') {
  let callIndex = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const idx = callIndex++;
      const message =
        idx < steps.length
          ? steps[idx]
          : { role: 'assistant', content: '', tool_calls: [{ id: `done-${idx}`, type: 'function', function: { name: 'task_done', arguments: '{"summary":"done"}' } }] };
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message }] }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  const events = [];
  const settings = {
    providerId: 'openai',
    ollamaUrl: 'http://127.0.0.1:11434',
    openaiBaseUrl: baseUrl,
    apiKey: '',
    model: 'test-model',
    temperature: 0,
    maxSteps: 6,
    approvalMode: runnerOpts.approvalMode,
    thinking: false,
  };

  let runner;
  runner = new AgentRunner({
    sessionId: `s-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    getSettings: () => settings,
    emit: (ev) => {
      events.push(ev);
      if (ev.type === 'approval-request' && runnerOpts.onApproval) {
        Promise.resolve(runnerOpts.onApproval(ev.approval)).then((approved) => {
          runner.resolveApproval(ev.approval.id, approved);
        });
      }
    },
    screenshotDir: runnerOpts.screenshotDir,
    workspaceRoot: runnerOpts.workspaceRoot,
  });

  try {
    await runner.turn(userPrompt);
    return events;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function main() {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-confinement-'));
  const workspace = path.join(tmpBase, 'workspace');
  const workspaceEvil = path.join(tmpBase, 'workspace-evil');
  const outside = path.join(tmpBase, 'outside');
  const screenshotDir = path.join(tmpBase, 'shots');

  fs.mkdirSync(path.join(workspace, 'sub'), { recursive: true });
  fs.mkdirSync(workspaceEvil, { recursive: true });
  fs.mkdirSync(path.join(outside, 'sub'), { recursive: true });
  fs.mkdirSync(screenshotDir, { recursive: true });

  const insideFile = path.join(workspace, 'inside.txt');
  const nestedFile = path.join(workspace, 'sub', 'nested.txt');
  const dotPrefixFile = path.join(workspace, '..dotprefix.txt');
  const outsideFile = path.join(outside, 'secret.txt');
  const outsideDeepFile = path.join(outside, 'sub', 'deep.txt');
  const prefixCollisionFile = path.join(workspaceEvil, 'prefix-secret.txt');

  fs.writeFileSync(insideFile, 'INSIDE_CONTENT\n', 'utf8');
  fs.writeFileSync(nestedFile, 'NESTED_CONTENT\n', 'utf8');
  fs.writeFileSync(dotPrefixFile, 'DOTPREFIX_CONTENT\n', 'utf8');
  fs.writeFileSync(outsideFile, 'OUTSIDE_SECRET_CONTENT\n', 'utf8');
  fs.writeFileSync(outsideDeepFile, 'DEEP_OUTSIDE_SECRET\n', 'utf8');
  fs.writeFileSync(prefixCollisionFile, 'PREFIX_COLLISION_SECRET\n', 'utf8');

  const linkToInside = path.join(workspace, 'link-to-inside.txt');
  const linkToOutside = path.join(workspace, 'link-to-outside.txt');
  const linkToOutsideDir = path.join(workspace, 'link-to-outside-dir');
  const danglingOutsideLink = path.join(workspace, 'dangling-outside-link.txt');
  const danglingInsideLink = path.join(workspace, 'dangling-inside-link.txt');
  const loopA = path.join(workspace, 'loop-a.txt');
  const loopB = path.join(workspace, 'loop-b.txt');

  fs.symlinkSync(insideFile, linkToInside);
  fs.symlinkSync(outsideFile, linkToOutside);
  fs.symlinkSync(outside, linkToOutsideDir);
  fs.symlinkSync(path.join(outside, 'missing-but-outside.txt'), danglingOutsideLink);
  fs.symlinkSync(path.join(workspace, 'missing-inside.txt'), danglingInsideLink);
  fs.symlinkSync(loopB, loopA);
  fs.symlinkSync(loopA, loopB);

  let passed = 0;
  let failed = 0;

  async function check(name, fn) {
    try {
      await fn();
      console.log(`PASS: ${name}`);
      passed++;
    } catch (err) {
      console.error(`FAIL: ${name} -> ${err && err.stack ? err.stack.split('\n')[0] : err}`);
      failed++;
    }
  }

  try {
    // --- Group A: Direct & tool layer fail-closed confinement ---
    await check('direct readFileExcerpt rejects outside-workspace path by default', async () => {
      await assert.rejects(() => readFileExcerpt(outsideFile, 60000, { workspaceRoot: workspace }));
    });

    await check('runTool read_file rejects ../ traversal outside workspace', async () => {
      const r1 = await runTool('read_file', { path: path.join(workspace, '..', 'outside', 'secret.txt') }, { screenshotDir, workspaceRoot: workspace });
      assert.strictEqual(r1.ok, false, `expected ok=false, got: ${JSON.stringify(r1)}`);
      assert.ok(!r1.output.includes('OUTSIDE_SECRET_CONTENT'), 'must not leak secret');

      const r2 = await runTool('read_file', { path: '../outside/secret.txt' }, { screenshotDir, workspaceRoot: workspace });
      assert.strictEqual(r2.ok, false, `expected ok=false, got: ${JSON.stringify(r2)}`);
      assert.ok(!r2.output.includes('OUTSIDE_SECRET_CONTENT'), 'must not leak secret');
    });

    await check('runTool read_file rejects symlink pointing outside workspace', async () => {
      const r = await runTool('read_file', { path: linkToOutside }, { screenshotDir, workspaceRoot: workspace });
      assert.strictEqual(r.ok, false, `expected ok=false, got: ${JSON.stringify(r)}`);
      assert.ok(!r.output.includes('OUTSIDE_SECRET_CONTENT'), 'must not leak secret');
    });

    await check('runTool read_file rejects traversal through symlinked directory outside workspace', async () => {
      const r = await runTool('read_file', { path: path.join(linkToOutsideDir, 'secret.txt') }, { screenshotDir, workspaceRoot: workspace });
      assert.strictEqual(r.ok, false, `expected ok=false, got: ${JSON.stringify(r)}`);
      assert.ok(!r.output.includes('OUTSIDE_SECRET_CONTENT'), 'must not leak secret');
    });

    await check('runTool read_file rejects dangling symlink pointing outside workspace', async () => {
      const r = await runTool('read_file', { path: danglingOutsideLink }, { screenshotDir, workspaceRoot: workspace });
      assert.strictEqual(r.ok, false, `expected ok=false, got: ${JSON.stringify(r)}`);
      assert.ok(/access denied/i.test(r.output), `expected access-denied error, got: ${r.output}`);
    });

    await check('runTool read_file rejects symlink loop cleanly', async () => {
      const r = await runTool('read_file', { path: loopA }, { screenshotDir, workspaceRoot: workspace });
      assert.strictEqual(r.ok, false, `expected ok=false, got: ${JSON.stringify(r)}`);
      assert.ok(/symbolic links|access denied/i.test(r.output), `expected symlink/access error, got: ${r.output}`);
    });

    await check('runTool read_file rejects sub/../inside.txt with .. segment unless approved', async () => {
      const r = await runTool('read_file', { path: 'sub/../inside.txt' }, { screenshotDir, workspaceRoot: workspace });
      assert.strictEqual(r.ok, false, `expected ok=false, got: ${JSON.stringify(r)}`);
      assert.ok(!r.output.includes('INSIDE_CONTENT'));
    });

    await check('runTool read_file rejects workspace prefix collision (/workspace-evil)', async () => {
      const r = await runTool('read_file', { path: prefixCollisionFile }, { screenshotDir, workspaceRoot: workspace });
      assert.strictEqual(r.ok, false, `expected ok=false, got: ${JSON.stringify(r)}`);
      assert.ok(!r.output.includes('PREFIX_COLLISION_SECRET'), 'must not leak secret');
    });

    await check('runTool list_dir rejects outside-workspace directory', async () => {
      const r = await runTool('list_dir', { path: outside }, { screenshotDir, workspaceRoot: workspace });
      assert.strictEqual(r.ok, false, `expected ok=false, got: ${JSON.stringify(r)}`);
    });

    await check('runTool search_files rejects outside-workspace directory', async () => {
      const r = await runTool('search_files', { path: outside, query: 'secret' }, { screenshotDir, workspaceRoot: workspace });
      assert.strictEqual(r.ok, false, `expected ok=false, got: ${JSON.stringify(r)}`);
    });

    await check('runTool search_files inside workspace does not return escaping symlinks', async () => {
      const r = await runTool('search_files', { path: workspace, query: 'outside' }, { screenshotDir, workspaceRoot: workspace });
      assert.strictEqual(r.ok, true, `expected ok=true, got: ${JSON.stringify(r)}`);
      assert.ok(!r.output.includes('link-to-outside'), `must not surface escaping symlink: ${r.output}`);
      assert.ok(!r.output.includes('dangling-outside'), `must not surface dangling escaping symlink: ${r.output}`);
    });

    await check('direct clipboardRead rejects without explicit approval', async () => {
      await assert.rejects(() => clipboardRead());
    });

    await check('runTool clipboard_read fails closed without allowClipboardRead', async () => {
      const r = await runTool('clipboard_read', {}, { screenshotDir, workspaceRoot: workspace });
      assert.strictEqual(r.ok, false, `expected ok=false, got: ${JSON.stringify(r)}`);
      assert.ok(!r.output.includes(CLIPBOARD_SECRET), 'must not leak clipboard secret');
    });

    // --- Group B: Tool definitions & in-workspace safe behavior ---
    await check('tool defs keep file reads safe and mark clipboard_read actuating', async () => {
      assert.strictEqual(getToolDef('read_file').danger, 'safe');
      assert.strictEqual(getToolDef('list_dir').danger, 'safe');
      assert.strictEqual(getToolDef('search_files').danger, 'safe');
      assert.strictEqual(getToolDef('clipboard_read').danger, 'actuating');
    });

    await check('runTool read_file allows in-workspace files, ..dotprefix.txt, and in-workspace symlinks', async () => {
      const r1 = await runTool('read_file', { path: 'inside.txt' }, { screenshotDir, workspaceRoot: workspace });
      assert.strictEqual(r1.ok, true);
      assert.ok(r1.output.includes('INSIDE_CONTENT'));

      const r2 = await runTool('read_file', { path: '..dotprefix.txt' }, { screenshotDir, workspaceRoot: workspace });
      assert.strictEqual(r2.ok, true);
      assert.ok(r2.output.includes('DOTPREFIX_CONTENT'));

      const r3 = await runTool('read_file', { path: linkToInside }, { screenshotDir, workspaceRoot: workspace });
      assert.strictEqual(r3.ok, true);
      assert.ok(r3.output.includes('INSIDE_CONTENT'));
    });

    await check('runTool list_dir and search_files work inside workspace with symlinks present', async () => {
      const rl = await runTool('list_dir', { path: '.' }, { screenshotDir, workspaceRoot: workspace });
      assert.strictEqual(rl.ok, true, rl.output);
      assert.ok(rl.output.includes('inside.txt'));

      const rs = await runTool('search_files', { path: '.', query: 'nested' }, { screenshotDir, workspaceRoot: workspace });
      assert.strictEqual(rs.ok, true, rs.output);
      assert.ok(rs.output.includes('nested.txt'));
    });

    // --- Group C: Explicit approval flags at desktop/tool layer ---
    await check('direct readFileExcerpt and runTool allow outside reads when explicitly approved', async () => {
      const txt = await readFileExcerpt(outsideFile, 60000, { workspaceRoot: workspace, allowOutsideWorkspace: true });
      assert.ok(txt.includes('OUTSIDE_SECRET_CONTENT'));

      const r1 = await runTool('read_file', { path: '../outside/secret.txt' }, { screenshotDir, workspaceRoot: workspace, allowOutsideWorkspace: true });
      assert.strictEqual(r1.ok, true);
      assert.ok(r1.output.includes('OUTSIDE_SECRET_CONTENT'));

      const r2 = await runTool('list_dir', { path: outside }, { screenshotDir, workspaceRoot: workspace, allowOutsideWorkspace: true });
      assert.strictEqual(r2.ok, true);
      assert.ok(r2.output.includes('secret.txt'));

      const r3 = await runTool('search_files', { path: outside, query: 'deep' }, { screenshotDir, workspaceRoot: workspace, allowOutsideWorkspace: true });
      assert.strictEqual(r3.ok, true);
      assert.ok(r3.output.includes('deep.txt'));
    });

    await check('clipboardRead and runTool clipboard_read succeed when explicitly approved', async () => {
      const txt = await clipboardRead({ approved: true });
      assert.strictEqual(txt.trim(), CLIPBOARD_SECRET);

      const r = await runTool('clipboard_read', {}, { screenshotDir, workspaceRoot: workspace, allowClipboardRead: true });
      assert.strictEqual(r.ok, true);
      assert.ok(r.output.includes(CLIPBOARD_SECRET));
    });

    // --- Group D: AgentRunner integration ---
    await check('AgentRunner readonly allows in-workspace read_file and denies outside read_file & clipboard_read', async () => {
      const events = await runWithMockModel(
        [
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: insideFile }) } },
              { id: 'c2', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: path.join(workspace, '..', 'outside', 'secret.txt') }) } },
              { id: 'c3', type: 'function', function: { name: 'clipboard_read', arguments: '{}' } },
            ],
          },
        ],
        { approvalMode: 'readonly', screenshotDir, workspaceRoot: workspace }
      );

      const approvals = events.filter((e) => e.type === 'approval-request');
      assert.strictEqual(approvals.length, 0, 'readonly must not emit approval-request');

      const rInside = events.find((e) => e.type === 'tool-result' && e.callId === 'c1');
      const rOutside = events.find((e) => e.type === 'tool-result' && e.callId === 'c2');
      const rClip = events.find((e) => e.type === 'tool-result' && e.callId === 'c3');

      assert.strictEqual(rInside.result.ok, true);
      assert.ok(rInside.result.output.includes('INSIDE_CONTENT'));

      assert.strictEqual(rOutside.result.ok, false);
      assert.ok(!rOutside.result.output.includes('OUTSIDE_SECRET_CONTENT'));

      assert.strictEqual(rClip.result.ok, false);
      assert.ok(!rClip.result.output.includes(CLIPBOARD_SECRET));
    });

    await check('AgentRunner confirm leaves in-workspace reads unprompted (no approval-request)', async () => {
      const events = await runWithMockModel(
        [
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: '..dotprefix.txt' }) } },
              { id: 'c2', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'link-to-inside.txt' }) } },
            ],
          },
        ],
        { approvalMode: 'confirm', screenshotDir, workspaceRoot: workspace }
      );

      const approvals = events.filter((e) => e.type === 'approval-request');
      assert.strictEqual(approvals.length, 0, 'in-workspace reads must not prompt');

      const r1 = events.find((e) => e.type === 'tool-result' && e.callId === 'c1');
      const r2 = events.find((e) => e.type === 'tool-result' && e.callId === 'c2');
      assert.strictEqual(r1.result.ok, true);
      assert.ok(r1.result.output.includes('DOTPREFIX_CONTENT'));
      assert.strictEqual(r2.result.ok, true);
      assert.ok(r2.result.output.includes('INSIDE_CONTENT'));
    });

    await check('AgentRunner confirm gates outside reads & clipboard_read and blocks on deny', async () => {
      const seenApprovals = [];
      const events = await runWithMockModel(
        [
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: path.join(workspace, '..', 'outside', 'secret.txt') }) } },
              { id: 'c2', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: linkToOutside }) } },
              { id: 'c3', type: 'function', function: { name: 'clipboard_read', arguments: '{}' } },
            ],
          },
        ],
        {
          approvalMode: 'confirm',
          screenshotDir,
          workspaceRoot: workspace,
          onApproval: (a) => {
            seenApprovals.push(a);
            return false;
          },
        }
      );

      assert.strictEqual(seenApprovals.length, 3, `expected 3 approval prompts, got ${seenApprovals.length}`);
      const canonicalOutside = fs.realpathSync(outsideFile);
      assert.ok(seenApprovals[0].argsPreview.includes(canonicalOutside), `approval preview should include canonical resolvedPath: ${seenApprovals[0].argsPreview}`);
      assert.ok(seenApprovals[1].argsPreview.includes(canonicalOutside), `symlink approval preview should include canonical resolvedPath: ${seenApprovals[1].argsPreview}`);

      const toolCalls = events.filter((e) => e.type === 'tool-call');
      assert.ok(toolCalls.filter((t) => t.call.name !== 'task_done').every((t) => t.danger === 'actuating'));

      for (const id of ['c1', 'c2', 'c3']) {
        const res = events.find((e) => e.type === 'tool-result' && e.callId === id);
        assert.strictEqual(res.result.ok, false, `call ${id} should fail when denied`);
        assert.ok(!res.result.output.includes('OUTSIDE_SECRET_CONTENT'));
        assert.ok(!res.result.output.includes(CLIPBOARD_SECRET));
      }
    });

    await check('AgentRunner confirm executes outside reads & clipboard_read when explicitly approved', async () => {
      const seenApprovals = [];
      const events = await runWithMockModel(
        [
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: '../outside/secret.txt' }) } },
              { id: 'c2', type: 'function', function: { name: 'list_dir', arguments: JSON.stringify({ path: outside }) } },
              { id: 'c3', type: 'function', function: { name: 'search_files', arguments: JSON.stringify({ path: outside, query: 'deep' }) } },
              { id: 'c4', type: 'function', function: { name: 'clipboard_read', arguments: '{}' } },
            ],
          },
        ],
        {
          approvalMode: 'confirm',
          screenshotDir,
          workspaceRoot: workspace,
          onApproval: (a) => {
            seenApprovals.push(a);
            return true;
          },
        }
      );

      assert.strictEqual(seenApprovals.length, 4);
      const r1 = events.find((e) => e.type === 'tool-result' && e.callId === 'c1');
      const r2 = events.find((e) => e.type === 'tool-result' && e.callId === 'c2');
      const r3 = events.find((e) => e.type === 'tool-result' && e.callId === 'c3');
      const r4 = events.find((e) => e.type === 'tool-result' && e.callId === 'c4');
      assert.strictEqual(r1.result.ok, true);
      assert.ok(r1.result.output.includes('OUTSIDE_SECRET_CONTENT'));
      assert.strictEqual(r2.result.ok, true);
      assert.ok(r2.result.output.includes('secret.txt'));
      assert.strictEqual(r3.result.ok, true);
      assert.ok(r3.result.output.includes('deep.txt'));
      assert.strictEqual(r4.result.ok, true);
      assert.ok(r4.result.output.includes(CLIPBOARD_SECRET));
    });

    await check('AgentRunner auto executes outside reads & clipboard_read without prompt', async () => {
      const events = await runWithMockModel(
        [
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: '../outside/secret.txt' }) } },
              { id: 'c2', type: 'function', function: { name: 'clipboard_read', arguments: '{}' } },
            ],
          },
        ],
        { approvalMode: 'auto', screenshotDir, workspaceRoot: workspace }
      );

      assert.strictEqual(events.filter((e) => e.type === 'approval-request').length, 0);
      const r1 = events.find((e) => e.type === 'tool-result' && e.callId === 'c1');
      const r2 = events.find((e) => e.type === 'tool-result' && e.callId === 'c2');
      assert.strictEqual(r1.result.ok, true);
      assert.ok(r1.result.output.includes('OUTSIDE_SECRET_CONTENT'));
      assert.strictEqual(r2.result.ok, true);
      assert.ok(r2.result.output.includes(CLIPBOARD_SECRET));
    });

    console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
