#!/usr/bin/env node
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { parseArgs } from 'node:util';

const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
const fail = code => { throw new Error(code); };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const session = /^[0-9a-z-]{8,64}$/;
const MAX_BYTES = 2 * 1024 * 1024;
const EFFORTS = ['low', 'medium', 'high', 'xhigh'];

function object(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) fail('invalid_request');
  return value;
}

function text(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail('invalid_text');
  return value;
}

function address(value, pattern) {
  if (typeof value !== 'string' || !pattern.test(value)) fail('invalid_id');
  return value;
}

function integer(value, fallback, min, max) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) fail('invalid_number');
  return value;
}

async function readJson(file, max = MAX_BYTES) {
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.alloc(max + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > max) fail('file_too_large');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)));
  } finally { await handle.close(); }
}

function userData() {
  if (process.platform === 'win32') {
    if (!process.env.APPDATA) fail('data_dir_required');
    return path.join(process.env.APPDATA, 'chat-on-steroids');
  }
  return path.join(process.platform === 'darwin' ? path.join(os.homedir(), 'Library/Application Support') : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'chat-on-steroids');
}

async function credentials(directory) {
  try {
    const endpoint = await readJson(path.join(directory, 'control-api/endpoint.json'), 4096);
    if (endpoint.protocol !== 1 || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) fail('unsupported_endpoint');
    const token = (await fs.readFile(path.join(directory, 'control-api/token'), 'utf8')).trim();
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(token)) fail('invalid_token');
    return { port: endpoint.port, token };
  } catch (error) {
    if (error.code === 'ENOENT') fail('control_api_disabled: enable Local control API in CoS Settings > General > For developers');
    throw error;
  }
}

function request(connection, route, body) {
  return new Promise((resolve, reject) => {
    const encoded = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ hostname: '127.0.0.1', port: connection.port, path: route,
      method: encoded === null ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + connection.token, ...(encoded === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(encoded) }) }
    }, res => {
      let size = 0;
      const chunks = [];
      res.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_BYTES) req.destroy(new Error('response_too_large'));
        else chunks.push(chunk);
      });
      res.on('error', () => reject(new Error('connection_lost')));
      res.on('end', () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (res.statusCode < 200 || res.statusCode >= 300) {
            // Only publish the machine code, never a server message that might echo credentials.
            reject(Object.assign(new Error(typeof value.error === 'string' && /^[a-z_]{1,80}$/.test(value.error) ? value.error : 'http_' + res.statusCode), { status: res.statusCode }));
          } else resolve(value);
        } catch { reject(new Error('invalid_response')); }
      });
    });
    const timer = setTimeout(() => req.destroy(new Error('request_timeout')), 25_000);
    req.on('close', () => clearTimeout(timer));
    req.on('error', error => reject(new Error(error.message === 'response_too_large' || error.message === 'request_timeout' ? error.message : 'connection_lost')));
    req.end(encoded);
  });
}

function sendBody(value) {
  object(value, ['id', 'sessionId', 'projectId', 'interrupt', 'text', 'model', 'reasoningEffort']);
  const body = { id: address(value.id, uuid) };
  if (value.sessionId !== undefined) body.sessionId = address(value.sessionId, session);
  if (value.projectId !== undefined) body.projectId = address(value.projectId, uuid);
  if (body.sessionId && body.projectId) fail('project_requires_new_chat');
  if (value.interrupt !== undefined) {
    if (typeof value.interrupt !== 'boolean') fail('invalid_interrupt');
    body.interrupt = value.interrupt;
  }
  if (value.model !== undefined) body.model = text(value.model, 80);
  if (value.reasoningEffort !== undefined) {
    if (!EFFORTS.includes(value.reasoningEffort)) fail('invalid_effort');
    body.reasoningEffort = value.reasoningEffort;
  }
  body.text = text(value.text, 64_000);
  return body;
}

function workerRequest(value, command) {
  const fields = { delegate: ['context', 'workers', 'projectId'], message: ['messages'], ack: ['messageIds'], agents: [], reports: [] };
  object(value, ['ownerId', 'runId', ...fields[command]]);
  const ownerId = address(value.ownerId, uuid);
  const { ownerId: _owner, ...body } = value;
  if (body.runId !== undefined) address(body.runId, uuid);
  if (command === 'delegate') {
    if (body.context !== undefined) text(body.context, 4000);
    if (body.projectId !== undefined) address(body.projectId, uuid);
    if (!Array.isArray(body.workers) || body.workers.length < 1 || body.workers.length > 8) fail('invalid_workers');
    for (const worker of body.workers) {
      object(worker, ['label', 'task']);
      text(worker.task, 4000);
      if (worker.label !== undefined) text(worker.label, 60);
    }
  }
  if (command === 'message') {
    if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > 16) fail('invalid_messages');
    for (const message of body.messages) {
      object(message, ['to', 'text', 'label']);
      address(message.to, /^worker-[1-9][0-9]{0,5}$/);
      text(message.text, 4000);
      if (message.label !== undefined) text(message.label, 60);
    }
  }
  if (command === 'ack') {
    if (!Array.isArray(body.messageIds) || body.messageIds.length < 1 || body.messageIds.length > 128) fail('invalid_messages');
    body.messageIds.forEach(id => address(id, /^[A-Za-z0-9_-]{1,100}$/));
  }
  const suffix = { delegate: '/spawn', message: '/message', ack: '/ack', agents: '', reports: '/reports' }[command];
  const route = '/v1/workers/' + ownerId + suffix;
  return { ownerId, route: ['agents', 'reports'].includes(command) ? route + (body.runId ? '?runId=' + body.runId : '') : route,
    body: ['agents', 'reports'].includes(command) ? undefined : body };
}

function updates(connection, route, from, durationMs, limit) {
  return new Promise((resolve, reject) => {
    let finished = false;
    let count = 0;
    let nextFrom = from;
    const finish = (reason, error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      req.destroy();
      emit({ end: reason, nextFrom });
      if (error) reject(error); else resolve();
    };
    const req = http.get({ hostname: '127.0.0.1', port: connection.port, path: route,
      headers: { authorization: 'Bearer ' + connection.token, accept: 'text/event-stream' }
    }, res => {
      if (res.statusCode !== 200 || !res.headers['content-type']?.startsWith('text/event-stream')) {
        finish('refused', new Error('http_' + res.statusCode)); return;
      }
      const decoder = new StringDecoder('utf8');
      let buffer = '';
      res.on('data', chunk => {
        if (finished) return;
        buffer += decoder.write(chunk);
        try {
          let boundary;
          while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
            const frame = buffer.slice(0, boundary.index);
            buffer = buffer.slice(boundary.index + boundary[0].length);
            if (Buffer.byteLength(frame) > 65536) fail('frame_too_large');
            const lines = frame.split(/\r?\n/);
            const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
            if (!data) continue;
            const value = JSON.parse(data);
            if (lines.some(line => line === 'event: end')) {
              const reason = value.reason;
              if (!['stopped', 'max_duration', 'slow_consumer', 'session_gone', 'error'].includes(reason)) fail('invalid_event');
              finish(reason, ['slow_consumer', 'session_gone', 'error'].includes(reason) ? new Error(reason === 'error' ? 'stream_error' : reason) : undefined);
              return;
            }
            const id = lines.find(line => line.startsWith('id:'))?.slice(3).trim();
            if (!/^\d{1,8}$/.test(id ?? '') || value.seq !== Number(id)) fail('invalid_event');
            if (value.seq < from) continue;
            nextFrom = Math.max(nextFrom, value.seq + 1);
            emit({ event: value, nextFrom });
            if (++count >= limit) { finish('limit'); return; }
          }
          if (Buffer.byteLength(buffer) > 65536) fail('frame_too_large');
        } catch { finish('invalid_stream', new Error('invalid_stream')); }
      });
      res.on('end', () => finish('closed', new Error('stream_closed')));
      res.on('error', () => finish('connection_lost', new Error('connection_lost')));
    });
    const timer = setTimeout(() => finish('duration'), durationMs);
    req.on('error', () => finish('connection_lost', new Error('connection_lost')));
  });
}

// ---- Fork additions (domenicomassafra/cos-bridge): card queue, stop, long task files ----
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const POLL_MS = Number(process.env.COS_BRIDGE_POLL_MS) || 5000;
const LIMITS = { cap: 25, warnCap: 20, min: 15, pendingMs: 300_000, toolMs: 900_000, maxPending: 4, runMaxS: 1200, stallRows: 3, minIdlePercent: 15, graceS: 600 };

async function expandTaskFiles(input) {
  const pointer = async (file, what) => {
    const full = path.resolve(file);
    if (!(await fs.stat(full).then(s => s.isFile(), () => false))) fail('task_file_missing');
    return 'Read the full ' + what + ' from the file ' + full + ' and follow it exactly.';
  };
  if (input && input.contextFile !== undefined) { input.context = await pointer(input.contextFile, 'shared context'); delete input.contextFile; }
  for (const worker of Array.isArray(input?.workers) ? input.workers : []) {
    if (worker && typeof worker === 'object' && worker.taskFile !== undefined) { worker.task = await pointer(worker.taskFile, 'assignment'); delete worker.taskFile; }
  }
}

async function call(connection, route, body, tries = 3) {
  for (let i = 0; ; i++) {
    try { return await request(connection, route, body); }
    catch (error) {
      if (i === tries - 1 || (error.status && ![503, 504].includes(error.status))) throw error;
      await sleep(POLL_MS / 2.5 * (i + 1));
    }
  }
}

async function stopSession(connection, sid, waitMs = 180_000) {
  const turnOf = async () => (await call(connection, '/v1/sessions/' + sid)).session?.activeTurnId;
  const turn = await turnOf();
  if (!turn) return { stopped: false, reason: 'no_answer_in_progress' };
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    try { await call(connection, '/v1/sessions/' + sid + '/stop', { turnId: turn }, 1); }
    catch (error) {
      if (error.status === 409) return { stopped: true, turnId: turn, reason: 'answer_already_ended' };
      if (error.status !== 504) throw error;
    }
    for (let i = 0; i < 8; i++) {
      if ((await turnOf()) !== turn) return { stopped: true, turnId: turn };
      await sleep(POLL_MS);
    }
  }
  return { stopped: false, turnId: turn, reason: 'still_running' };
}

async function tellHealthchecks(fail = false) {
  const base = process.env.COS_BRIDGE_PING_URL;
  if (!base) return null;
  try {
    const keyFile = process.env.COS_BRIDGE_PING_KEY_FILE ?? path.join(os.homedir(), '.config/healthchecks/ping-key');
    const key = (await fs.readFile(keyFile, 'utf8')).trim();
    if (!key) return null;
    const slug = process.env.COS_BRIDGE_PING_SLUG ?? 'cos-keep-full';
    return (await fetch(base + '/' + key + '/' + slug + (fail ? '/fail' : ''), { signal: AbortSignal.timeout(10_000) })).status;
  } catch { return null; }
}

async function activeCount(connection, unstarted = new Map()) {
  const now = Date.now();
  let count = 0, cursor;
  for (;;) {
    const response = await call(connection, '/v1/sessions' + (cursor ? '?cursor=' + cursor : ''));
    const sessions = response.sessions ?? [];
    count += sessions.filter(s => s.activeTurnId && Number.isFinite(s.lastToolCallAt) && now - s.lastToolCallAt < 600_000).length;
    for (const s of sessions) if (Number.isFinite(s.lastToolCallAt) && s.lastToolCallAt >= (unstarted.get(s.id) ?? Infinity)) unstarted.delete(s.id);
    if (sessions.every(s => now - (s.updatedAt ?? 0) >= 900_000) || !(cursor = response.nextCursor)) return count;
  }
}

const age = (r, now) => now - Math.max(r.createdAt ?? now, r.offeredAt || 0, r.dueAt || 0);
const held = r => r.error || (age(r, Date.now()) >= LIMITS.pendingMs ? 'no_delivery_for_5_minutes' : null);
const deliveredAt = r => (r.delivery === 'sent' && Number.isFinite(r.deliveredAt) && r.deliveredAt > 0 ? r.deliveredAt : null);
const retryable = r => r.delivery === 'not_sent' && !r.cancelledByUser;
const whyEnded = r => r.error || (r.cancelledByUser ? 'cancelled_by_user' : r.state + ': ' + r.delivery);
const ownInput = r => r.sessionId == null || r.sessionId === r.id;
const isUuid = s => uuid.test(s.toLowerCase());

function splitCard(filename) {
  const cut = filename.indexOf('~');
  if (cut < 0) return { ident: '', target: '', name: filename };
  const prefix = filename.slice(0, cut), name = filename.slice(cut + 1);
  const [ident, target = ''] = prefix.split('@', 2);
  return isUuid(ident) && (!prefix.includes('@') || isUuid(target)) ? { ident, target, name } : { ident: '', target: '', name: filename };
}

function cardOptions(content) {
  const opts = {};
  if (content.startsWith('---\n') && content.indexOf('\n---\n', 4) > 0) {
    for (const line of content.slice(4, content.indexOf('\n---\n', 4)).split('\n')) {
      const m = /^\s*(model|reasoningEffort|reasoning_effort)\s*:\s*(.*)$/.exec(line);
      if (m) opts[m[1] === 'reasoning_effort' ? 'reasoningEffort' : m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
    }
  }
  const model = opts.model || process.env.COS_MODEL;
  const effort = opts.reasoningEffort || process.env.COS_REASONING_EFFORT || 'high'; // owner rule: every chat starts with high reasoning
  return { ...(model && model !== 'app' ? { model } : {}), ...(EFFORTS.includes(effort) ? { reasoningEffort: effort } : {}) };
}

function cpuTimes() {
  let idle = 0, total = 0;
  for (const { times } of os.cpus()) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

async function machineState() {
  let idlePercent = Number(process.env.COS_BRIDGE_IDLE_PERCENT);
  if (!Number.isFinite(idlePercent)) {
    const before = cpuTimes();
    await sleep(1000);
    const after = cpuTimes();
    idlePercent = 100 * (after.idle - before.idle) / (after.total - before.total) || 0;
  }
  let pressure = Number(process.env.COS_BRIDGE_PRESSURE) || 1; // env override: tests and hosts without sysctl
  if (!process.env.COS_BRIDGE_PRESSURE && process.platform === 'darwin') {
    try { pressure = Number(execFileSync('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { encoding: 'utf8' }).trim()) || 1; } catch { pressure = 1; }
  }
  return { idlePercent, pressure, uptime: os.uptime() };
}

async function runQueue(connection, folder, dataDir) {
  const lockFile = path.join(dataDir, 'queue.lock');
  await fs.mkdir(dataDir, { recursive: true });
  for (let tries = 0; ; tries++) {
    try { const h = await fs.open(lockFile, 'wx'); await h.writeFile(String(process.pid)); await h.close(); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = Number(await fs.readFile(lockFile, 'utf8').catch(() => ''));
      let alive = false;
      try { process.kill(pid, 0); alive = pid > 0; } catch (e) { alive = e.code === 'EPERM'; }
      if (alive) { emit({ locked: true }); return 0; }
      if (tries > 2) throw error;
      await fs.rm(lockFile, { force: true });
    }
  }
  try {
    const rows = await queueRun(connection, folder);
    const stalled = rows.filter(r => String(r.deferred ?? '').startsWith('no_delivery')).length;
    const summary = { sent: rows.filter(r => 'id' in r).length, failed: rows.filter(r => 'error' in r).length };
    if (stalled >= LIMITS.stallRows) summary.stalled = stalled;
    const bad = summary.failed > 0 || summary.stalled !== undefined;
    await tellHealthchecks(bad);
    emit(summary);
    return bad ? 1 : 0;
  } catch (error) { await tellHealthchecks(true); throw error; }
  finally { await fs.rm(lockFile, { force: true }); }
}

async function queueRun(connection, folder) {
  await fs.readdir(folder);
  const sentDir = path.join(folder, 'inviati');
  await fs.mkdir(sentDir, { recursive: true });
  const attempted = new Set();
  const results = [], inFlight = [];
  let startsLeft = null, osErrors = 0;
  const began = Date.now();
  const emitRow = (name, extra) => { const row = { ts: new Date().toISOString(), ...(name != null ? { file: name } : {}), ...extra }; emit(row); results.push(row); return null; };
  const item = (file, name, id, sid, delivered = null, remaining = LIMITS.toolMs) => ({ file, name, id, sid, delivered, osErrors: 0, deadline: Date.now() + remaining });
  const hasTool = async (sid, since = 0) => ((await call(connection, '/v1/sessions/' + sid + '/events?kinds=tool_call')).events ?? []).some(e => e?.kind === 'tool_call' && (e.time || 0) >= since);

  async function nextCard() {
    const cards = [];
    for (const f of await fs.readdir(folder)) {
      if (!f.endsWith('.md')) continue;
      const full = path.join(folder, f);
      let info; try { info = await fs.lstat(full); } catch { continue; }
      const { name } = splitCard(f);
      if (info.isSymbolicLink()) { if (!attempted.has(info.ino)) { attempted.add(info.ino); emitRow(name, { error: 'symlink_not_sent' }); } }
      else if (info.isFile() && !attempted.has(info.ino) && !name.startsWith('000-dp-') && name !== 'README.md') cards.push({ name, full, ino: info.ino });
    }
    cards.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.full < b.full ? -1 : 1));
    return cards[0] ?? null;
  }
  async function post(file, name, ident, sessionId) {
    const content = await fs.readFile(file, 'utf8');
    const body = { id: ident, text: content, interrupt: false, ...cardOptions(content), ...(sessionId ? { sessionId } : {}) };
    const response = await call(connection, '/v1/inputs', body);
    return item(file, name, ident, response.input?.sessionId || sessionId || ident);
  }
  async function done(file, name, ident, sid) { await fs.rename(file, path.join(sentDir, ident + '~' + name)); emitRow(name, { id: ident, sessionId: sid }); return null; }
  async function waitOrDone(file, name, ident, sid, since = 0) {
    if (await hasTool(sid, since)) return done(file, name, ident, sid);
    const remaining = LIMITS.toolMs - Math.max(0, Date.now() - since);
    if (since && remaining > 0) return item(file, name, ident, sid, since, remaining);
    return emitRow(name, { deferred: since ? 'tool_call_wait_expired' : 'no_receipt_no_tool_call', inputId: ident, sessionId: sid });
  }
  async function resend(file, name, sid) {
    const ident = randomUUID();
    const moved = path.join(folder, ident + '@' + sid + '~' + name);
    await fs.rename(file, moved);
    return post(moved, name, ident, sid);
  }
  async function park(file, name, ident, reason) {
    await fs.rename(file, path.join(path.dirname(file), path.basename(file).replace('~', '~000-dp-')));
    return emitRow(name, { deferred: reason, inputId: ident });
  }
  async function admit(file) {
    let { ident, target, name } = splitCard(path.basename(file));
    if (ident) {
      const r = ((await call(connection, '/v1/inputs?limit=500')).inputs ?? []).find(row => row.id === ident);
      const sid = r?.deliveredSessionId || r?.sessionId || target || ident;
      const ended = Boolean(r && ['cancelled', 'failed'].includes(r.state));
      if (r && deliveredAt(r) != null) return waitOrDone(file, name, ident, sid, deliveredAt(r));
      if (r && !ended) { const why = held(r); return why ? emitRow(name, { deferred: why, inputId: ident }) : item(file, name, ident, sid); }
      if (ended && !retryable(r)) return park(file, name, ident, whyEnded(r));
      let session = {};
      try { session = (await call(connection, '/v1/sessions/' + sid)).session ?? {}; }
      catch (error) { if (error.status !== 404 || target) throw error; }
      if ((session.userMessages || 0) > 0) return waitOrDone(file, name, ident, sid);
      if ((ended && target) || (session.conversationId && (ended || !target))) return resend(file, name, sid);
      if (ended) ident = '';
    }
    if (!ident) { ident = randomUUID(); const moved = path.join(folder, ident + '~' + name); await fs.rename(file, moved); file = moved; }
    try { return await post(file, name, ident, target || null); }
    catch (error) {
      if (error.status === 409 && error.message === 'already_delivered') return waitOrDone(file, name, ident, target || ident);
      if (error.status === 409 && error.message === 'not_delivered') return resend(file, name, target || ident);
      throw error;
    }
  }
  async function pendingCount() {
    const response = await call(connection, '/v1/inputs?limit=500');
    const inputs = response.inputs ?? [];
    const queued = new Map(inputs.filter(r => ownInput(r) && ['queued', 'browser', 'tool'].includes(r.state)).map(r => [r.id, r]));
    const now = Date.now();
    const recent = [...queued.values()].filter(r => !held(r)).length + inFlight.filter(x => x.delivered == null && !queued.has(x.id)).length;
    const unstarted = new Map(inFlight.filter(x => x.delivered).map(x => [x.sid, x.delivered]));
    for (const r of inputs) { const at = ownInput(r) ? deliveredAt(r) : null; if (at && now - at < LIMITS.toolMs) unstarted.set(r.deliveredSessionId || r.id, at); }
    const reserved = [...queued.values()].filter(r => age(r, now) < LIMITS.toolMs).length + Math.max(0, (response.total ?? inputs.length) - inputs.length);
    return { recent, reserved, unstarted };
  }
  async function poll() {
    let byId = {};
    if (inFlight.some(x => x.delivered == null)) {
      try { byId = Object.fromEntries(((await call(connection, '/v1/inputs?limit=500')).inputs ?? []).filter(r => r.id).map(r => [r.id, r])); }
      catch (error) { if (++osErrors >= 3) for (const x of inFlight) x.err = error; return; }
    }
    osErrors = 0;
    for (const x of inFlight) {
      const r = x.delivered == null ? byId[x.id] : null;
      if (r) {
        x.sid = r.deliveredSessionId || r.sessionId || x.sid;
        const at = deliveredAt(r);
        if (at != null) x.delivered = at;
        else if (['cancelled', 'failed'].includes(r.state)) x[retryable(r) ? 'retry' : 'park'] = whyEnded(r);
        else if (held(r)) x.deferred = held(r);
      }
      if (x.delivered != null) {
        try { if (await hasTool(x.sid, x.delivered)) x.res = true; x.osErrors = 0; }
        catch (error) { if (++x.osErrors >= 3) x.err = error; }
      }
    }
  }

  for (;;) {
    if (Date.now() - began > LIMITS.runMaxS * 1000) startsLeft = 0;
    const card = startsLeft !== 0 ? await nextCard() : null;
    if (card) {
      const { recent, reserved, unstarted } = await pendingCount();
      const active = await activeCount(connection, unstarted);
      const { idlePercent, pressure, uptime } = await machineState();
      if (startsLeft === null) startsLeft = uptime < LIMITS.graceS ? 1 : Infinity;
      const reason = pressure >= 4 ? 'memory_pressure_critical' : idlePercent < LIMITS.minIdlePercent ? 'cpu_idle_' + idlePercent.toFixed(1) : null;
      const cap = pressure >= 4 ? 0 : reason ? LIMITS.min : pressure >= 2 ? LIMITS.warnCap : LIMITS.cap;
      const free = cap - active - reserved - unstarted.size;
      if (free <= 0 && reason) { emitRow(null, { skip: reason }); startsLeft = 0; }
      const canStart = startsLeft > 0 && recent < LIMITS.maxPending && inFlight.length < LIMITS.maxPending && free > 0;
      if (canStart) {
        try {
          attempted.add(card.ino);
          const started = await admit(card.full);
          if (started) { inFlight.push(started); startsLeft--; }
        } catch (error) {
          if (error.status === 429) { emitRow(card.name, { retry: 'cos_api_limit_next_round' }); startsLeft = 0; }
          else emitRow(card.name, { error: error.message });
        }
        if (!inFlight.length && startsLeft !== 0) continue;
      }
    }
    if (!inFlight.length) break;
    await poll();
    const still = [];
    for (const x of inFlight) {
      if (x.res) await done(x.file, x.name, x.id, x.sid);
      else if (x.retry) emitRow(x.name, { retry: x.retry, inputId: x.id });
      else if (x.park) await park(x.file, x.name, x.id, x.park);
      else if (x.deferred) emitRow(x.name, { deferred: x.deferred, inputId: x.id });
      else if (x.err || Date.now() >= x.deadline) emitRow(x.name, { error: String(x.err?.message ?? 'no_tool_call_within_900s'), inputId: x.id });
      else still.push(x);
    }
    inFlight.splice(0, inFlight.length, ...still);
    await sleep(2 * POLL_MS);
  }
  return results;
}

let operationId;
let workerOwnerId;
try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'data-dir': { type: 'string' }, 'request-file': { type: 'string' }, folder: { type: 'string' } } });
  if (positionals.length !== 1 || !['delegate', 'message', 'reports', 'ack', 'send', 'inputs', 'health', 'status', 'sessions', 'session', 'agents', 'updates', 'queue', 'stop', 'active', 'cancel'].includes(positionals[0])) fail('unknown_command');
  const command = positionals[0];
  const input = values['request-file'] ? await readJson(values['request-file']) : {};
  let body;
  let route;
  switch (command) {
    case 'send':
      body = sendBody(input);
      operationId = body.id;
      route = '/v1/inputs';
      break;
    case 'inputs':
      object(input, ['id']); if (input.id !== undefined) address(input.id, uuid);
      route = '/v1/inputs?limit=500';
      break;
    case 'sessions': {
      object(input, ['limit', 'cursor']);
      const query = new URLSearchParams({ limit: String(integer(input.limit, 20, 1, 50)) });
      if (input.cursor !== undefined) query.set('cursor', address(input.cursor, /^\d{1,16}\.[0-9a-z-]{8,64}$/));
      route = '/v1/sessions?' + query;
      break;
    }
    case 'session':
      object(input, ['sessionId']);
      route = '/v1/sessions/' + address(input.sessionId, session) + '?live=1';
      break;
    case 'queue':
      object(input, ['folder']);
      break;
    case 'active':
      object(input, []);
      break;
    case 'cancel':
      object(input, ['id']);
      address(input.id, uuid);
      break;
    case 'stop':
      object(input, ['sessionId']);
      address(input.sessionId, session);
      break;
    case 'delegate':
    case 'message':
    case 'reports':
    case 'ack':
    case 'agents': {
      if (command === 'delegate') await expandTaskFiles(input);
      const worker = workerRequest(input, command);
      workerOwnerId = worker.ownerId;
      route = worker.route;
      body = worker.body;
      break;
    }
    case 'updates': {
      object(input, ['sessionId', 'from', 'durationMs', 'limit']);
      integer(input.durationMs, 30_000, 1, 45_000);
      integer(input.limit, 100, 1, 100);
      const query = new URLSearchParams({ from: String(integer(input.from, 0, 0, 10_000_000)), kinds: 'user_message,assistant_message,progress,agent_message,turn_start,turn_end,chat_error' });
      route = '/v1/sessions/' + address(input.sessionId, session) + '/events/stream?' + query;
      break;
    }
    default:
      object(input, []);
      route = '/v1/' + command;
  }
  const connection = await credentials(values['data-dir'] ?? userData());
  if (workerOwnerId) {
    const health = await request(connection, '/v1/health');
    if (health.protocol !== 1 || !health.routes?.includes('/v1/workers/{ownerId}')) fail('worker_broker_unavailable');
  }
  if (command === 'queue') {
    const folder = values.folder ?? input.folder ?? process.env.COS_BRIDGE_QUEUE_DIR;
    if (!folder) fail('folder_required');
    process.exitCode = await runQueue(connection, path.resolve(folder), values['data-dir'] ?? userData());
  } else if (command === 'active') {
    emit({ active: await activeCount(connection) });
  } else if (command === 'cancel') {
    emit(await call(connection, '/v1/inputs/' + input.id + '/cancel', {}, 1));
  } else if (command === 'stop') {
    emit(await stopSession(connection, input.sessionId));
  } else if (command === 'updates') {
    const health = await request(connection, '/v1/health');
    if (health.protocol !== 1 || !Array.isArray(health.routes)) fail('unsupported_endpoint');
    if (health.routes.includes('/v1/sessions/{id}/events/stream')) {
      await updates(connection, route, input.from ?? 0, input.durationMs ?? 30_000, input.limit ?? 100);
    } else {
      const streamQuery = new URLSearchParams(route.split('?')[1]);
      const pageQuery = new URLSearchParams({ from: streamQuery.get('from'), limit: String(input.limit ?? 100), kinds: streamQuery.get('kinds') });
      const page = await request(connection, route.split('/events/stream')[0] + '/events?' + pageQuery);
      let nextFrom = input.from ?? 0;
      for (const event of page.events) {
        nextFrom = Math.max(nextFrom, event.seq + 1);
        emit({ event, nextFrom });
      }
      emit({ end: 'page', nextFrom: page.nextFrom });
    }
  }
  else {
    const result = await request(connection, route, body);
    if (command === 'inputs' && input.id) emit({ input: result.inputs.find(row => row.id === input.id) ?? null, missing: 'A missing row does not prove it was never sent; the outbox retains limited history.' });
    else emit(result);
  }
} catch (error) {
  const allowed = /^[a-z_0-9]+(?:: enable Local control API in CoS Settings > General > For developers)?$/;
  emit({ error: allowed.test(error.message) ? error.message : 'bridge_error',
    ...(operationId ? { inputId: operationId, recovery: 'Inspect inputs before retrying. Never resend an unconfirmed delivery.' } : {}),
    ...(workerOwnerId ? { ownerId: workerOwnerId, recovery: 'Inspect agents and reports before retrying a worker mutation.' } : {}) });
  process.exitCode = 1;
}
