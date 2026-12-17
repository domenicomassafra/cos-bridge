import { execFile } from 'node:child_process';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.mjs';

const script = path.resolve('bin/cos-bridge.mjs');
const owner = '11111111-1111-4111-8111-111111111111';
let directory, folder, server, posted, postedAt, activeSessions, stopCalls, activeTurn, deferFirstToolPoll, toolPolls;

beforeEach(async () => {
  directory = await makeTempDir('cos-bridge-queue-');
  folder = path.join(directory, 'coda');
  await fs.mkdir(path.join(directory, 'control-api'));
  await fs.mkdir(folder);
  posted = []; postedAt = []; activeSessions = 0; stopCalls = 0; activeTurn = 'turn-1';
  deferFirstToolPoll = false; toolPolls = new Set();
  server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    const send = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.url === '/v1/health') return send({ protocol: 1, routes: ['/v1/workers/{ownerId}'] });
    if (req.method === 'POST' && req.url === '/v1/inputs') {
      posted.push(body);
      postedAt.push(performance.now());
      return send({ input: { ...body, state: 'tool', delivery: 'sent', deliveredAt: Date.now() - 1000, deliveredSessionId: 'sess-' + posted.length } }, 202);
    }
    if (req.url === '/v1/inputs?limit=500') return send({ inputs: posted.map((b, i) => ({ ...b, state: 'complete', delivery: 'sent', deliveredAt: Date.now() - 1000, deliveredSessionId: 'sess-' + (i + 1) })), total: posted.length });
    if (req.url === '/v1/sessions') {
      return send({ sessions: Array.from({ length: activeSessions }, (_, i) => ({ id: 'a' + i, activeTurnId: 't', lastToolCallAt: Date.now() - 1000, updatedAt: Date.now() })) });
    }
    if (req.method === 'POST' && req.url.includes('/cancel')) return send({ input: { state: 'cancelled' } });
    if (req.url.includes('/events?kinds=tool_call')) {
      if (deferFirstToolPoll && !toolPolls.has(req.url)) { toolPolls.add(req.url); return send({ events: [] }); }
      return send({ events: [{ kind: 'tool_call', time: Date.now() }] });
    }
    if (req.method === 'POST' && req.url.endsWith('/stop')) { stopCalls++; activeTurn = null; return send({}); }
    if (/^\/v1\/sessions\/[a-z0-9-]+$/.test(req.url)) return send({ session: { activeTurnId: activeTurn } });
    if (req.url === '/v1/workers/' + owner + '/spawn') { posted.push(body); return send({ runId: owner, workers: [] }, 202); }
    send({}, 404);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await fs.writeFile(path.join(directory, 'control-api/endpoint.json'), JSON.stringify({ protocol: 1, port: server.address().port }));
  await fs.writeFile(path.join(directory, 'control-api/token'), 'fixture-token\n');
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(() => resolve()));
  await removeTempDir(directory);
});

function run(args, { request, env = {}, uptime = 3600 } = {}) {
  return new Promise(async resolve => {
    const clock = 'data:text/javascript,' + encodeURIComponent('import os from "node:os"; os.uptime = () => ' + uptime);
    const full = ['--import', clock, script, ...args, '--data-dir', directory];
    if (request) { const file = path.join(directory, 'request.json'); await fs.writeFile(file, JSON.stringify(request)); full.push('--request-file', file); }
    execFile(process.execPath, full, { timeout: 20_000, env: { ...process.env, COS_BRIDGE_POLL_MS: '50', COS_BRIDGE_PING_URL: '', COS_BRIDGE_IDLE_PERCENT: '50', COS_BRIDGE_PRESSURE: '1', ...env } }, (error, stdout, stderr) => {
      const rows = stdout.trim() ? stdout.trim().split('\n').map(line => JSON.parse(line)) : [];
      resolve({ code: error ? Number(error.code) || 1 : 0, rows, stderr });
    });
  });
}

it('sends a card with high reasoning, archives it after the first tool call, and passes cards over 4000 characters whole', async () => {
  const long = 'x'.repeat(5000);
  await fs.writeFile(path.join(folder, '010-long.md'), long);
  const result = await run(['queue', '--folder', folder]);
  expect(result.code, result.stderr).toBe(0);
  expect(posted).toHaveLength(1);
  expect(posted[0]).toMatchObject({ text: long, reasoningEffort: 'high', interrupt: false });
  expect((await fs.readdir(folder)).filter(f => f.endsWith('.md'))).toEqual([]);
  expect((await fs.readdir(path.join(folder, 'inviati'))).some(f => f.endsWith('~010-long.md'))).toBe(true);
  expect(result.rows.at(-1)).toEqual({ sent: 1, failed: 0 });
});

it('takes model and effort from the card front matter', async () => {
  await fs.writeFile(path.join(folder, 'a.md'), '---\nmodel: gpt-6-2\nreasoning_effort: xhigh\n---\nDo it.');
  await run(['queue', '--folder', folder]);
  expect(posted[0]).toMatchObject({ model: 'gpt-6-2', reasoningEffort: 'xhigh' });
});

it('sends nothing when the queue is empty and never invents cards', async () => {
  const result = await run(['queue', '--folder', folder]);
  expect(posted).toHaveLength(0);
  expect(result.rows.at(-1)).toEqual({ sent: 0, failed: 0 });
});

it('refuses to open chats at the cap of 25, and at 20 when memory pressure is warn', async () => {
  await fs.writeFile(path.join(folder, 'a.md'), 'task');
  activeSessions = 25;
  await run(['queue', '--folder', folder]);
  expect(posted).toHaveLength(0);
  activeSessions = 20;
  await run(['queue', '--folder', folder], { env: { COS_BRIDGE_PRESSURE: '2' } });
  expect(posted).toHaveLength(0);
  await run(['queue', '--folder', folder], { env: { COS_BRIDGE_PRESSURE: '1' } });
  expect(posted).toHaveLength(1);
});

it('stops new chats under critical memory pressure even below the minimum', async () => {
  await fs.writeFile(path.join(folder, 'a.md'), 'task');
  const result = await run(['queue', '--folder', folder], { env: { COS_BRIDGE_PRESSURE: '4', COS_BRIDGE_IDLE_PERCENT: '10' } });
  expect(posted).toHaveLength(0);
  expect(result.rows.some(r => r.skip === 'memory_pressure_critical')).toBe(true);
});

it('starts only one chat in the boot grace period', async () => {
  await fs.writeFile(path.join(folder, 'a.md'), 'task');
  await fs.writeFile(path.join(folder, 'b.md'), 'task');
  const result = await run(['queue', '--folder', folder], { uptime: 60 });
  expect(result.code, result.stderr).toBe(0);
  expect(posted).toHaveLength(1);
});

it('reaches the 15-chat floor when CPU is busy', async () => {
  await fs.writeFile(path.join(folder, 'a.md'), 'task');
  await fs.writeFile(path.join(folder, 'b.md'), 'task');
  activeSessions = 14;
  const result = await run(['queue', '--folder', folder], { env: { COS_BRIDGE_IDLE_PERCENT: '10', COS_BRIDGE_PRESSURE: '2' } });
  expect(result.code, result.stderr).toBe(0);
  expect(posted).toHaveLength(1);
  expect(result.rows.some(r => r.skip === 'cpu_idle_10.0')).toBe(true);
});

it.skipIf(process.platform !== 'darwin').each([[2, 0, false, 20], [4, 15, true, 1]])('re-samples pressure %i and records in-flight deliveries before stopping', async (pressure, active, delay, expected) => {
  activeSessions = active; deferFirstToolPoll = delay;
  for (let i = 0; i < 30; i++) await fs.writeFile(path.join(folder, `${String(i).padStart(2, '0')}.md`), 'task');
  const bin = path.join(directory, 'bin');
  const sysctl = path.join(bin, 'sysctl');
  const counter = path.join(directory, 'pressure-samples');
  await fs.mkdir(bin);
  await fs.writeFile(sysctl, `#!/bin/sh
count=0
if [ -f "$COS_BRIDGE_PRESSURE_COUNTER" ]; then read count < "$COS_BRIDGE_PRESSURE_COUNTER"; fi
count=$((count + 1))
printf '%s\\n' "$count" > "$COS_BRIDGE_PRESSURE_COUNTER"
if [ "$count" -eq 1 ]; then printf '1\\n'; else printf '%s\\n' "$COS_BRIDGE_NEXT_PRESSURE"; fi
`);
  await fs.chmod(sysctl, 0o755);
  const result = await run(['queue', '--folder', folder], { env: {
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
    COS_BRIDGE_PRESSURE: '',
    COS_BRIDGE_PRESSURE_COUNTER: counter,
    COS_BRIDGE_NEXT_PRESSURE: String(pressure)
  } });
  expect(result.code, result.stderr).toBe(0);
  expect(posted).toHaveLength(expected);
  expect(postedAt.slice(1).every((time, index) => time - postedAt[index] >= 100)).toBe(true);
  expect((await fs.readdir(folder)).filter(f => f.endsWith('.md'))).toHaveLength(30 - expected);
  expect((await fs.readdir(path.join(folder, 'inviati'))).filter(f => f.endsWith('.md'))).toHaveLength(expected);
  expect(Number(await fs.readFile(counter, 'utf8'))).toBeGreaterThan(1);
});

it('skips parked cards, README and symbolic links', async () => {
  await fs.writeFile(path.join(folder, '000-dp-parked.md'), 'no');
  await fs.writeFile(path.join(folder, 'README.md'), 'no');
  await fs.writeFile(path.join(directory, 'outside.md'), 'secret');
  await fs.symlink(path.join(directory, 'outside.md'), path.join(folder, 'link.md'));
  const result = await run(['queue', '--folder', folder]);
  expect(posted).toHaveLength(0);
  expect(result.rows.some(r => r.error === 'symlink_not_sent')).toBe(true);
  expect(result.code).toBe(1);
});

it('stops the running answer of a chat and rejects a bad session id', async () => {
  const result = await run(['stop'], { request: { sessionId: 'sess-12345678' } });
  expect(result.rows[0]).toMatchObject({ stopped: true, turnId: 'turn-1' });
  expect(stopCalls).toBe(1);
  expect((await run(['stop'], { request: { sessionId: '../x' } })).code).toBe(1);
});

it('points a worker at a task file instead of the 4000 character limit, and refuses a missing file', async () => {
  const taskFile = path.join(directory, 'task.md');
  await fs.writeFile(taskFile, 'y'.repeat(9000));
  const ok = await run(['delegate'], { request: { ownerId: owner, workers: [{ label: 'a', taskFile }] } });
  expect(ok.code, ok.stderr).toBe(0);
  expect(posted[0].workers[0].task).toContain(taskFile);
  expect(posted[0].workers[0].task.length).toBeLessThan(4000);
  const bad = await run(['delegate'], { request: { ownerId: owner, workers: [{ taskFile: path.join(directory, 'nope.md') }] } });
  expect(bad.code).toBe(1);
  expect(bad.rows[0].error).toBe('task_file_missing');
});

it('refuses an unknown reasoning effort on send', async () => {
  const result = await run(['send'], { request: { id: owner, text: 'hi', reasoningEffort: 'ultra' } });
  expect(result.code).toBe(1);
  expect(result.rows[0].error).toBe('invalid_effort');
});

it('counts active chats and cancels a queued input', async () => {
  activeSessions = 7;
  expect((await run(['active'])).rows[0]).toEqual({ active: 7 });
  expect((await run(['cancel'], { request: { id: owner } })).rows[0]).toEqual({ input: { state: 'cancelled' } });
  expect((await run(['cancel'], { request: { id: 'nope' } })).code).toBe(1);
});
