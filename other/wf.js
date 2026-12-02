#!/usr/bin/env node
import fs from 'fs';
import { promises as fsp } from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import WebSocket from 'ws';
import { spawn } from 'child_process';
import { parseWfInvocation, formatWfResult } from './wf-commands.js';

let ENDPOINT = process.env.WF_ENDPOINT || 'ws://localhost:8845';
let CONFIG_PATH = path.join(os.homedir(), '.webfoundry', 'config.env');

async function main() {
  let verbose = false;
  try {
    let parsed = parseWfInvocation(process.argv.slice(2), { defaultCur: cursorFromEnv() });
    verbose = parsed.verbose;
    if (parsed.help) {
      process.stdout.write(parsed.stdout);
      process.stderr.write(parsed.stderr);
      process.exit(parsed.code);
    }
    let command = parsed.command;
    if (parsed.spec.companion) return runCompanion();
    if (parsed.spec.local) {
      let { configPath } = await resolveProjectId();
      let { reflectProject } = await import('./reflect.js');
      let formatted = formatWfResult(parsed.spec, reflectProject(path.dirname(configPath)), process.argv.slice(2));
      process.stdout.write(formatted.stdout);
      process.stderr.write(formatted.stderr);
      process.exit(formatted.code ?? 0);
    }
    let payload = { name: command.name || parsed.subcmd, params: command.params || {} };
    if (!payload.name) throw new Error('Unable to resolve command name.');
    let key = await loadClientKey();
    let instance = parsed.route.instance ?? process.env.WF_INSTANCE ?? null;
    if (parsed.spec.anyProject) payload.anyProject = true;
    let call = (proc, params, projectId = null) => invokeCompanion(key, proc, params, projectId);
    let invoke = (target, projectId) => call('wf:invoke', { command: payload, instance: target }, projectId);
    let result;
    if (parsed.spec.openBrowser) result = await openInstance(call, parsed.command.params.url);
    else if (parsed.spec.rpc) result = { success: true, instances: await call(parsed.spec.rpc, {}) };
    else if (parsed.spec.fanOut && !instance) {
      let instances = await call('wf:instances', {});
      if (!instances.length) throw new Error('No Webfoundry instances connected.');
      result = { success: true, instances: await Promise.all(instances.map(x => invoke(x.id))) };
    } else {
      let projectId = null;
      if (!parsed.spec.anyProject) projectId = parsed.route.project ?? (instance ? await resolveProjectId().then(x => x.projectId, () => null) : (await resolveProjectId()).projectId);
      result = await invoke(instance, projectId);
      if (parsed.spec.reload && result?.success) result = await awaitReconnect(call, result);
      if (parsed.spec.close && result?.success) result = await awaitDisconnect(call, result);
    }
    let formatted = formatWfResult(parsed.spec, result, process.argv.slice(2));
    process.stdout.write(formatted.stdout);
    process.stderr.write(formatted.stderr);
    if (formatted.code) process.exit(formatted.code);
  } catch (err) {
    if ((verbose || err?.verbose) && err?.stack) console.error(err.stack);
    else console.error(err.message || err);
    process.exit(1);
  }
}

async function loadClientKey() {
  if (process.env.WF_CLIENT_KEY) return process.env.WF_CLIENT_KEY;
  try {
    let content = await fsp.readFile(CONFIG_PATH, 'utf8');
    for (let line of content.split(/\r?\n/)) {
      let [key, ...rest] = line.split('=');
      if (key === 'WF_CLIENT_KEY') {
        return rest.join('=').trim();
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  throw new Error('WF_CLIENT_KEY not found. Set the environment variable or run the Companion to generate ~/.webfoundry/config.env.');
}

// Each agent gets its own designer cursor. An agent CLI's session id is the best identity available
// without help; subagents usually share it, so they should set WF_CURSOR themselves.
function cursorFromEnv() {
  let { WF_CURSOR, WF_SESSION, CLAUDE_CODE_SESSION_ID, CODEX_THREAD_ID, CODEX_SESSION_ID } = process.env;
  if (WF_CURSOR) return WF_CURSOR;
  let session = WF_SESSION || CLAUDE_CODE_SESSION_ID || CODEX_THREAD_ID || CODEX_SESSION_ID;
  return session ? session.slice(0, 8) : 'master';
}

// The Companion serves the directory it starts in and may prompt on the terminal, so it runs here,
// attached to this terminal. Ctrl-C already reaches both processes, so wf only waits on SIGINT;
// signals sent to wf alone (kill <pid>) are passed on. wf then exits the way the Companion did.
function runCompanion() {
  let script = new URL('./companion/companion.js', import.meta.url).pathname;
  let child = spawn(process.execPath, [script], { stdio: 'inherit' });
  process.on('SIGINT', () => {});
  for (let sig of ['SIGTERM', 'SIGHUP']) process.on(sig, () => child.kill(sig));
  child.on('error', err => { console.error(`Couldn't start the Companion: ${err.message}`); process.exit(1) });
  child.on('exit', (code, sig) => {
    if (!sig) process.exit(code ?? 0);
    process.removeAllListeners(sig);
    process.kill(process.pid, sig);
  });
}

function launchBrowser(url) {
  let [cmd, ...args] = process.env.WF_BROWSER ? [process.env.WF_BROWSER] : process.platform === 'darwin' ? ['open'] : process.platform === 'win32' ? ['cmd', '/c', 'start', ''] : ['xdg-open'];
  spawn(cmd, [...args, url], { detached: true, stdio: 'ignore' }).on('error', err => console.error(`Couldn't open a browser: ${err.message}`)).unref();
}

async function openInstance(call, url) {
  let before = await call('wf:instances', {}).catch(() => []);
  let origin = before.find(x => !x.collab && x.origin)?.origin || 'https://webfoundry.app';
  url ||= process.env.WF_URL || `${origin}/editor.html`;
  launchBrowser(url);
  let known = new Set(before.map(x => x.id));
  for (let i = 0; i < 30; i++) {
    await new Promise(pres => setTimeout(pres, 500));
    let added = (await call('wf:instances', {}).catch(() => [])).find(x => !known.has(x.id));
    if (added) return { success: true, url, instance: added.id };
  }
  return { success: true, url, instance: null };
}

// The tab keeps its instance id across reloads (sessionStorage), so wait for that id to drop off
// and come back, and report the project it reopened.
async function awaitReconnect(call, result) {
  let gone = false;
  for (let i = 0; i < 60; i++) {
    await new Promise(pres => setTimeout(pres, 500));
    let x = (await call('wf:instances', {}).catch(() => [])).find(x => x.id === result.id);
    if (!x) { gone = true; continue }
    // Back with its project reopened (identify only names the project once it's selected).
    if ((gone || i >= 6) && (!result.project || x.project === result.project || i >= 40)) return { ...result, reconnected: true, project: x.project ?? null };
  }
  return { ...result, reconnected: false };
}

async function awaitDisconnect(call, result) {
  for (let i = 0; i < 20; i++) {
    await new Promise(pres => setTimeout(pres, 500));
    if (!(await call('wf:instances', {}).catch(() => [])).some(x => x.id === result.id)) return { ...result, disconnected: true };
  }
  return { ...result, disconnected: false };
}

async function invokeCompanion(key, proc, params, projectId) {
  return new Promise((resolve, reject) => {
    let ws = new WebSocket(ENDPOINT);
    let rpcid = crypto.randomUUID();
    let sent = false;
    // A few seconds past the Companion's own wait (10s, or 40s for pages and new projects), so its
    // precise "Timed out waiting for Webfoundry response" arrives first when the IDE is the slow part.
    let timeout = setTimeout(() => {
      ws.terminate();
      reject(new Error(sent ? 'No response from the Companion.' : 'Connection timed out.'));
    }, params.command?.name === 'deploy' ? 605000 : params.command?.params?.page || params.command?.name === 'createProject' ? 45000 : 15000);

    let dispose = (err) => {
      clearTimeout(timeout);
      if (err) reject(err);
      ws.close();
    };

    ws.on('error', err => dispose(err));
    ws.on('close', () => {});

    ws.on('message', msg => {
      let data;
      try {
        data = JSON.parse(msg);
      } catch {
        return dispose(new Error('Received non-JSON response from Companion.'));
      }
      if (data.type === 'handshake' && data.status === 'hello') {
        ws.send(JSON.stringify({ type: 'handshake', key }));
        return;
      }
      if (data.type === 'handshake' && data.status === 'error') {
        dispose(new Error(data.reason ? `Companion handshake failed: ${data.reason}` : 'Companion handshake failed.'));
        return;
      }
      if (data.type === 'handshake' && data.status === 'ok') {
        ws.send(JSON.stringify({ type: 'identify', kind: 'cli', projectId }));
        ws.send(JSON.stringify({ type: `rpc:${proc}`, rpcid, projectId, ...params }));
        sent = true;
        return;
      }
      if (data.type === 'rpc:response' && data.rpcid === rpcid) {
        if (data.error) dispose(new Error(data.error));
        else {
          clearTimeout(timeout);
          ws.close();
          resolve(data.data);
        }
      }
    });
  });
}

async function resolveProjectId() {
  let dir = process.cwd();
  while (true) {
    let configPath = path.join(dir, 'wf.config.js');
    if (fs.existsSync(configPath)) {
      return { projectId: path.basename(dir), configPath };
    }
    let parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('wf.config.js not found (run wf from inside a Webfoundry project).');
}

main();
