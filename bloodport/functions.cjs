#!/usr/bin/env node
// Blood owns the emulator CLI and service lifetimes. Keep the stream proxy and
// worker protocol here so binary bodies never pass through a text transport.
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const readline = require('node:readline');
const { parseArgs } = require('node:util');

const { values } = parseArgs({ options: {
  project: { type: 'string', default: 'demo-firelite' },
  host: { type: 'string', default: '127.0.0.1' },
  port: { type: 'string', default: '5001' },
  watch: { type: 'string', default: 'functions' },
  filter: { type: 'string', multiple: true, default: [] },
  'no-reload': { type: 'boolean' },
  'selective-load': { type: 'boolean' },
} });
const source = path.resolve(values.watch);
const worker = require.resolve('../crates/firelite/src/functions_worker.cjs');
const options = { filters: values.filter, selectiveLoad: values['selective-load'] };
const children = new Set();
let active;
let loading = false;
let pending = false;
let stopping = false;

function selected({ entryId, name }) {
  return !options.filters.length || options.filters.some(filter =>
    [entryId, name].some(id => id === filter || id.startsWith(`${filter}.`) || id.startsWith(`${filter}/`)));
}

function startWorker() {
  const child = spawn(process.execPath, [
    worker,
    source, values.project, JSON.stringify(options),
  ], { stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
  children.add(child);
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => fail(new Error('worker startup timed out')), 120000);
    function fail(error) {
      clearTimeout(timeout);
      child.kill('SIGKILL');
      reject(error);
    }
    child.once('error', fail);
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      children.delete(child);
      const error = new Error(`worker exited (${signal || code})`);
      reject(error);
      if (active?.child === child && !stopping) {
        active = undefined;
        console.error(error.message, 'restarting');
        setTimeout(() => { if (!active && !loading) reload(); }, 250);
      }
    });
    readline.createInterface({ input: child.stdout }).once('line', line => {
      clearTimeout(timeout);
      try {
        const message = JSON.parse(line);
        if (message.type !== 'ready') throw new Error(message.message || 'invalid worker response');
        const functions = message.functions.filter(selected);
        const routes = new Map(functions.filter(fn => fn.trigger.type === 'https')
          .map(fn => [`${fn.region}/${fn.name}`, fn]));
        resolve({ child, port: message.port, functions, routes });
      } catch (error) {
        fail(error);
      }
    });
  });
}

async function reload() {
  if (stopping) return;
  if (loading) {
    pending = true;
    return;
  }
  loading = true;
  try {
    const next = await startWorker();
    active?.child.kill('SIGKILL');
    active = next;
    console.log(`functions loaded: ${next.functions.map(fn => fn.entryId).join(', ')}`);
  } catch (error) {
    console.error(error.message);
    if (!active) shutdown(1);
  } finally {
    loading = false;
    if (pending) {
      pending = false;
      reload();
    }
  }
}

// Like the native supervisor, ignore dependencies, symlinks and build noise.
async function snapshot(dir = source, files = []) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory() && !['node_modules', '.git', '.firebase', 'coverage'].includes(entry.name)) {
      await snapshot(file, files);
    } else if (entry.isFile() && /\.(js|cjs|mjs|json|ts|tsx)$/.test(entry.name)) {
      files.push([file, (await fs.stat(file)).mtimeMs]);
    }
  }
  if (dir === source) return JSON.stringify(files);
}

async function watch(previous) {
  try {
    const current = await snapshot();
    if (previous !== undefined && current !== previous) reload();
    previous = current;
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(error.message);
  }
  if (!stopping) setTimeout(watch, 500, previous).unref();
}

const aliases = new Map([
  ['google.storage.object.finalize', 'google.cloud.storage.object.v1.finalized'],
  ['google.pubsub.topic.publish', 'google.cloud.pubsub.topic.v1.messagePublished'],
]);
const canonical = type => aliases.get(type) || type;
function matches({ trigger }, event) {
  if (trigger.type !== 'event' || canonical(trigger.eventType) !== canonical(event.type)) return false;
  const { resource } = trigger;
  if (resource == null) return true;
  const attributes = { bucket: event.data?.bucket, topic: event.source?.split('/topics/')[1] };
  if (typeof resource === 'string') {
    return Object.entries(attributes).some(([key, id]) => id &&
      (resource === id || resource.endsWith(`/${key}s/${id}`)));
  }
  return typeof resource === 'object' && Object.entries(resource).every(([key, id]) =>
    typeof id === 'string' && attributes[key] === id);
}

const invoke = fn => `/__firelite__/invoke/${encodeURIComponent(fn.entryId)}`;
async function dispatch(req, res, current) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const event = JSON.parse(body);
  if (typeof event?.type !== 'string' || typeof event.source !== 'string') return reply(res, 400, 'invalid event');
  let delivered = 0;
  for (const fn of current.functions.filter(fn => matches(fn, event))) {
    try {
      const response = await fetch(`http://127.0.0.1:${current.port}${invoke(fn)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body, redirect: 'manual',
      });
      if (!response.ok) throw new Error(await response.text());
      delivered++;
    } catch (error) {
      console.error(`event handler ${fn.entryId} failed:`, error.message);
    }
  }
  res.setHeader('content-type', 'application/json');
  reply(res, 200, JSON.stringify({ delivered }));
}

function reply(res, status, message) {
  res.writeHead(status).end(message);
}

function headersForProxy(headers) {
  const result = { ...headers };
  for (const key of ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade', ...(headers.connection || '').toLowerCase().split(',')]) {
    delete result[key.trim()];
  }
  return result;
}

const server = http.createServer((req, res) => {
  const pathname = req.url.split('?', 1)[0];
  if (!active) return reply(res, 503, 'functions worker unavailable');
  if (pathname === '/__/health') return reply(res, 200, 'ok');
  if (pathname === '/__/events' && req.method === 'POST' &&
      ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) {
    dispatch(req, res, active).catch(() => reply(res, 400, 'invalid event'));
    return;
  }
  const route = /^\/([^/]+)\/([^/]+\/[^/]+)(\/.*)?$/.exec(pathname);
  const fn = route && route[1] === values.project && active.routes.get(route[2]);
  if (!fn) return reply(res, 404, 'function not found');
  const headers = headersForProxy(req.headers);
  delete headers.host;
  const upstream = http.request({
    host: '127.0.0.1', port: active.port, method: req.method, headers,
    path: invoke(fn) + (route[3] || '/') + req.url.slice(pathname.length),
  }, response => {
    res.writeHead(response.statusCode, headersForProxy(response.headers));
    response.on('error', () => res.destroy());
    response.pipe(res);
  });
  upstream.on('error', () => {
    if (res.headersSent) res.destroy();
    else reply(res, 502, 'function worker request failed');
  });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
});

function shutdown(code) {
  stopping = true;
  process.exitCode = code;
  server.close();
  server.closeAllConnections();
  for (const child of children) child.kill('SIGKILL');
}
// A Blood process terminated by a signal may not run its normal cleanup.
const parent = process.ppid;
setInterval(() => { if (process.ppid !== parent) shutdown(0); }, 1000).unref();
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
server.on('error', error => {
  console.error(error.message);
  shutdown(1);
});
server.listen(Number(values.port), values.host, () => {
  if (!values['no-reload']) watch();
  reload();
});
