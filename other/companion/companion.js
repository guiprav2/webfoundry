#!/usr/bin/env node
import chokidar from 'chokidar';
import dotenv from 'dotenv';
import fs, { promises as fsp } from 'fs';
import getpass from './getpass.js';
import os from 'os';
import path from 'path';
import pidtree from 'pidtree';
import pty from 'node-pty';
import readline from 'readline';
import server from './server.js';
import { execFile } from 'child_process';
import { glob } from 'glob';
import { mkdirp } from 'mkdirp';
import { promisify } from 'util';
import { rimraf } from 'rimraf';
import { buildGitignoreMatcher } from './gitignore.js';

let execFileAsync = promisify(execFile);
let configDir = `${process.env.HOME}/.webfoundry`;
mkdirp.sync(configDir);
let configFile = `${configDir}/config.env`;
let ocl = console.log;
console.log = () => null;
fs.existsSync(configFile) && dotenv.config({ path: configFile });
console.log = ocl;
if (!process.env.WF_CLIENT_KEY) {
  console.log(`Since this app offers a shell via WebSocket, it's important to authenticate before allowing access.`);
  console.log(`You can find your Webfoundry client key in the settings menu of the app.`);
  let key = await getpass('Enter a secret Webfoundry client key used for authentication: ');
  if (!key) { console.log('WF_CLIENT_KEY cannot be empty. Exiting.'); process.exit(1) }
  fs.appendFileSync(configFile, `WF_CLIENT_KEY=${key}\n`);
  process.env.WF_CLIENT_KEY = key;
  console.log(`WF_CLIENT_KEY saved to ${configFile}.`);
}

let workspace = process.cwd();
if (!fs.existsSync(`${workspace}/.webfoundry`)) {
  console.log(`No .webfoundry file found in: ${workspace}`);
  await new Promise(pres => {
    let rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question('Would you like to initialize a Webfoundry workspace here? (y/N): ', answer => {
      rl.close();
      let yes = answer.trim().toLowerCase();
      if (yes !== 'y' && yes !== 'yes') process.exit(0);
      fs.writeFileSync(`${workspace}/.webfoundry`, '');
      pres();
    });
  });
}

let s = server(process.env.WF_CLIENT_KEY);
// Without a listener, eventemitter2 throws on 'error' (bad key, invalid JSON, socket errors) and the process exits.
s.events.on('error', ({ error }) => console.error(error?.message ?? error));
s.events.on('connected', () => console.log('Client connected (handshake OK).'));
s.events.on('disconnected', () => console.log('Client disconnected.'));

// Clients send paths relative to the workspace (`<project>/<file>`). Anything absolute or
// climbing out with `..` is refused. Checked lexically, so linked projects (top-level symlinks)
// keep working.
function inWorkspace(p) {
  if (typeof p !== 'string' || !p || path.isAbsolute(p) || p.includes('\0')) throw new Error(`Path outside the workspace: ${p}`);
  let abs = path.resolve(workspace, p);
  if (!abs.startsWith(workspace + path.sep)) throw new Error(`Path outside the workspace: ${p}`);
  return p;
}

let lastOps = new Map();
function markFileOp(ws, relPath) {
  if (!ws) return;
  let map = lastOps.get(ws) ?? new Map();
  map.set(relPath, Date.now());
  lastOps.set(ws, map);
}
setInterval(() => {
  let now = Date.now();
  for (let [ws, paths] of lastOps) {
    for (let [p, t] of paths) {
      if (now - t > 500) paths.delete(p);
    }
    if (paths.size === 0) lastOps.delete(ws);
  }
}, 1000);

// List files under a path, filtering by .gitignore and defaults
// Note: build matcher per request root so the caller's .gitignore is honored.
s.rpc('files:list', async ({ path: listRoot }) => {
  inWorkspace(listRoot);
  return await listFiles(listRoot);
});

async function listFiles(listRoot) {
  // Only honor the .gitignore at the listing root; use it to prune traversal
  let ignoreGlobs = buildGlobIgnoresFromGitignore(listRoot);
  let files = await glob(`${listRoot}/**/*`, { nodir: true, dot: true, ignore: ignoreGlobs });
  // Final guard for negations and edge cases using listRoot's .gitignore only
  let localIsIgnored = buildGitignoreMatcher(listRoot);
  files = files.filter(p => !localIsIgnored(p));
  // glob's nodir doesn't catch symlinks to directories; they can't be loaded as files.
  let isDir = await Promise.all(files.map(p => fsp.stat(p).then(x => x.isDirectory(), () => false)));
  return files.filter((p, i) => !isDir[i]);
}

s.rpc('files:stat', async ({ path }) => {
  inWorkspace(path);
  try { return await fsp.stat(path) }
  catch (err) { if (err.code === 'ENOENT') return null; throw err }
});

s.rpc('files:load', async ({ path }) => {
  inWorkspace(path);
  try { return (await fsp.readFile(path)).toString('base64') }
  catch (err) { if (err.code === 'ENOENT') return null; throw err }
});

// replace unlinks first (git objects are read-only), and append lets callers send files in chunks
// that fit the WebSocket payload limit. Chunked callers should only pass mode with the last chunk.
s.rpc('files:save', async ({ ws, path, data, mode, replace, append }) => {
  inWorkspace(path);
  await mkdirp(path.split('/').slice(0, -1).join('/'));
  if (replace) await fsp.rm(path, { force: true });
  await fsp[append ? 'appendFile' : 'writeFile'](path, Buffer.from(data, 'base64'));
  if (mode) await fsp.chmod(path, mode);
  markFileOp(ws, path);
});

s.rpc('files:mkdir', async ({ path }) => { await mkdirp(inWorkspace(path)) });

// Lists everything inside the .git entries under root (repositories and submodule gitfiles), which
// files:list leaves out. Directories are included because git needs refs/ and objects/ even when empty.
// Symlinks are skipped. A .git under a gitignored directory is skipped along with that directory.
s.rpc('files:gitEntries', async ({ path: root }) => {
  inWorkspace(root);
  return await gitEntries(root);
});

async function gitEntries(root) {
  let ignore = buildGlobIgnoresFromGitignore(root).filter(x => !/\/\.git\/\*\*$/.test(x));
  let localIsIgnored = buildGitignoreMatcher(root);
  let entries = [];
  async function walk(p) {
    let st = await fsp.lstat(p);
    if (st.isSymbolicLink()) return;
    if (!st.isDirectory()) return entries.push({ path: p, mode: st.mode & 0o777 });
    entries.push({ path: p, dir: true });
    for (let x of await fsp.readdir(p)) await walk(`${p}/${x}`);
  }
  for (let x of await glob(`${root}/**/.git`, { dot: true, ignore: [...ignore, `${root}/**/node_modules/**`] })) {
    let parent = path.dirname(x);
    if (parent === path.normalize(root) || !localIsIgnored(parent)) await walk(x);
  }
  return entries;
}

// Everything under root that files:list and files:gitEntries leave out, so turning Companion FS off
// wouldn't copy it into browser storage: gitignored paths, node_modules, swap files, symlinks to
// directories, empty directories. Paths are relative to root. A directory whose whole contents are
// left out is reported once ({ path: 'dir/', files: n }); an empty one is { path: 'dir/', files: 0 }.
s.rpc('files:leftOut', async ({ path: root }) => {
  inWorkspace(root);
  root = path.normalize(root);
  let kept = new Set((await listFiles(root)).map(x => path.normalize(x)));
  let git = new Set((await gitEntries(root)).map(x => path.normalize(x.path)));
  let rel = p => path.relative(root, p).split(path.sep).join('/');
  async function walk(p) {
    let st = await fsp.lstat(p);
    if (kept.has(p) || git.has(p)) return { out: [], all: false, files: 0 }; // git dirs are copied whole
    if (st.isSymbolicLink() || !st.isDirectory()) return { out: [{ path: rel(p), files: 1 }], all: true, files: 1 };
    let names = await fsp.readdir(p);
    if (!names.length) return { out: [{ path: `${rel(p)}/`, files: 0 }], all: true, files: 0 };
    let kids = [];
    for (let x of names.sort()) kids.push(await walk(path.join(p, x)));
    let files = kids.reduce((n, x) => n + x.files, 0);
    if (p !== root && kids.every(x => x.all)) return { out: [{ path: `${rel(p)}/`, files }], all: true, files };
    return { out: kids.flatMap(x => x.out), all: false, files };
  }
  return (await walk(root)).out;
});

// Deletes exactly the given files (the ones Companion FS off just copied), then the directories
// that end up empty, deepest first, without touching anything else under root.
s.rpc('files:rmPaths', async ({ ws, path: root, paths = [], dirs = [] }) => {
  inWorkspace(root);
  root = path.normalize(root);
  let parents = new Set(dirs.map(x => path.normalize(inWorkspace(x))));
  let realRoot = await fsp.realpath(root);
  for (let x of paths) {
    let p = path.normalize(inWorkspace(x));
    if (!p.startsWith(root + path.sep)) throw new Error(`Not under ${root}: ${x}`);
    // A path through a symlinked directory would delete the link's target, maybe outside the project.
    let dir = path.resolve(path.dirname(p));
    if (await fsp.realpath(dir).catch(() => null) !== path.join(realRoot, path.relative(path.resolve(root), dir))) continue;
    await fsp.rm(p, { force: true });
    markFileOp(ws, x);
    for (let d = path.dirname(p); d.startsWith(root + path.sep); d = path.dirname(d)) parents.add(d);
  }
  for (let d of [...parents].sort((a, b) => b.length - a.length)) {
    try { await fsp.rmdir(d) } catch (err) { if (err.code !== 'ENOTEMPTY' && err.code !== 'ENOENT' && err.code !== 'EEXIST') throw err }
  }
  try { await fsp.rmdir(root) } catch {} // Gone only if nothing was kept.
});

s.rpc('files:mv', async ({ path, newPath }) => await fsp.rename(inWorkspace(path), inWorkspace(newPath)));
s.rpc('files:rm', async ({ ws, path }) => { await rimraf(inWorkspace(path)); markFileOp(ws, path) });
// Build an ignore matcher from .gitignore (root only) plus default ignores
// Build absolute ignore globs for `glob({ ignore })` from a single directory's .gitignore
// Notes:
// - Negated patterns cannot be represented here; they are handled by the final filter.
// - For directory patterns (trailing '/') and simple names (no glob meta), add both the
//   directory itself and all descendants to enable traversal pruning.
function buildGlobIgnoresFromGitignore(root) {
  let globs = [];
  let gi = path.join(root, '.gitignore');
  let rootPosix = root.split(path.sep).join('/');
  // Always skip VCS metadata under the listing root
  globs.push(`${rootPosix}/.git/**`);
  globs.push(`${rootPosix}/**/.git/**`);
  function stripInlineComment(s) {
    let out = '';
    let esc = false;
    for (let ch of s) {
      if (ch === '#' && !esc) break;
      if (ch === '\\' && !esc) { esc = true; continue }
      if (esc) { out += ch; esc = false; continue }
      out += ch;
    }
    if (esc) out += '\\';
    return out;
  }
  try {
    if (!fs.existsSync(gi)) return globs;
    let raw = fs.readFileSync(gi, 'utf8');
    for (let rawLine of raw.split(/\r?\n/)) {
      let line = rawLine;
      if (!line) continue;
      if (/^\s*#/.test(line)) continue;
      line = stripInlineComment(line).trim();
      if (!line) continue;
      let negate = line.startsWith('!');
      if (negate) continue; // only used in final filter
      let pattern = negate ? line.slice(1) : line;
      if (pattern.startsWith('./')) pattern = pattern.slice(2);
      let anchored = pattern.startsWith('/');
      if (anchored) pattern = pattern.slice(1);
      let dirOnly = pattern.endsWith('/');
      if (dirOnly) pattern = pattern.slice(0, -1);
      let hasMeta = /[\*\?\[\]\{\}]/.test(pattern);
      let treatAsDir = dirOnly || !hasMeta;
      // Build absolute base
      let base = anchored ? `${rootPosix}/${pattern}` : `${rootPosix}/**/${pattern}`;
      // Ignore the base pattern itself (files and directories with this name/pattern)
      globs.push(base);
      // If treated as dir, also ignore everything underneath for pruning
      if (treatAsDir) globs.push(`${base}/**`);
    }
  } catch (err) {
    console.error('Failed to build glob ignores:', err);
  }
  return globs;
}

let isIgnored = buildGitignoreMatcher(workspace);

// chokidar has no symlink cycle protection, so directory symlinks forming loops make it walk
// and retain ever-longer logical paths until the heap runs out. Only top-level links (linked
// projects) are followed, matching how files:list's glob treats symlinks.
function isNestedDirSymlink(p) {
  if (!p.startsWith(workspace + path.sep) || !p.slice(workspace.length + 1).includes(path.sep)) return false;
  try { return fs.lstatSync(p).isSymbolicLink() && fs.statSync(p).isDirectory() }
  catch { return false }
}

let watcher = chokidar.watch(workspace, {
  ignoreInitial: true,
  ignored: p => /(^|[\\/])node_modules([\\/]|$)/.test(p) || isIgnored(p) || isNestedDirSymlink(p)
});
['add', 'change', 'unlink'].forEach(event => {
  watcher.on(event, path => {
    // Extra guard: never broadcast events for ignored paths
    try { if (isIgnored(path)) return } catch {}
    let relPath = path.slice(workspace.length + 1);
    let type = `files:${event === 'unlink' ? 'rm' : event}`;
    let now = Date.now();
    let exclude = new Set();
    for (let [ws, paths] of lastOps) if (now - (paths.get(path) ?? 0) < 500) exclude.add(ws);
    s.broadcast({ type, path: relPath }, exclude);
  });
});

let terminals = {};
s.rpc('shell:spawn', async ({ ws, shell, subdir, cols, rows }) => {
  shell ??= 'bash';
  let cwd = workspace;
  subdir && (cwd += `/${inWorkspace(subdir)}`);
  await mkdirp(cwd);
  let session = crypto.randomUUID();
  let term = pty.spawn(shell, [], { name: 'xterm-color', cols, rows, cwd, env: { WF_SESSION: session, ...process.env } });
  term.session = session;
  term.ws = ws;
  terminals[session] = term;
  term.on('data', data => ws.send(JSON.stringify({ type: 'shell', subtype: 'stream', pipe: 'stdout', session, payload: Buffer.from(data).toString('base64') })));
  let lastLabel;
  term.monint = setInterval(async () => {
    try {
      let pids = await pidtree(term.pid);
      pids.push(term.pid);
      let { stdout } = await execFileAsync('ps', ['-o', 'pid=,comm=', '-p', pids.join(',')]);
      let lines = stdout.trim().split('\n').filter(Boolean);
      let procs = lines.map(line => {
        let [pidStr, ...cmdParts] = line.trim().split(/\s+/);
        return { pid: Number(pidStr), command: cmdParts.join(' ') };
      })
      let names = procs.map(p => p.command);
      let process = names.at(-1);
      let lastPid = procs.at(-1)?.pid;
      let cwd = null;
      try { cwd = await fsp.readlink(`/proc/${lastPid}/cwd`) } catch {}
      let label = 'system';
      if (cwd) {
        if (cwd === workspace) label = 'workspace';
        else if (cwd.startsWith(workspace + '/')) {
          let rel = cwd.slice(workspace.length + 1);
          label = rel.split('/')[0] || 'workspace';
        }
      }
      label += ` (${process})`
      if (lastLabel === label) return
      lastLabel = label;
      ws.send(JSON.stringify({ type: 'shell', subtype: 'label', session, label }))
    } catch (err) {
      if (err.code === 'ESRCH' || err.code === 'ENOENT') return
      console.error('process monitor error:', err)
    }
  }, 500)
  term.on('exit', () => {
    clearInterval(term.monint);
    delete terminals[session];
    ws.send(JSON.stringify({ type: 'shell:close', session }));
  });
  return session;
});

s.rpc('shell:resize', ({ session, cols, rows }) => {
  let term = terminals[session];
  if (!term) throw new Error(`Unknown terminal session: ${session}`);
  term.resize(cols, rows);
});

s.rpc('shell:kill', ({ session }) => {
  let term = terminals[session];
  if (!term) throw new Error(`Unknown terminal session: ${session}`);
  clearInterval(term.monint);
  term.kill();
});

s.events.on('message:shell', ({ session, payload }) => {
  let term = terminals[session];
  if (!term) return console.error(`Unknown terminal session: ${session}`);
  term.write(Buffer.from(payload, 'base64').toString('utf-8'));
});

console.log('Webfoundry Companion listening on ws://localhost:8845/');
console.log(`Current workspace: ${workspace}`);
