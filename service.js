import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const providerId = 'ext-antigravity-usage';
const agyTimeoutMs = 12_000;
const maxBufferBytes = 512 * 1024;
const maxWindows = 32;
const maxNameLength = 128;
const maxErrorLength = 1_500;

const reservedNames = new Set(['__proto__', 'constructor', 'prototype']);

const windowMeta = {
  '5h': { label: '5h', seconds: 18_000, order: 0 },
  daily: { label: 'Daily', seconds: 86_400, order: 1 },
  '7d': { label: 'Weekly', seconds: 604_800, order: 2 },
  weekly: { label: 'Weekly', seconds: 604_800, order: 2 },
};

const groupLabelAliases = new Map([
  ['gemini models', 'Gemini'],
  ['claude and gpt models', 'Claude & GPT'],
]);

const clampPercent = (value) => Math.min(100, Math.max(0, value));
const truncate = (value, max) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);
const failure = (error) => ({ ok: false, configured: true, error: truncate(error, maxErrorLength), usage: null });

export function formatGroupLabel(name) {
  if (typeof name !== 'string') return '';
  const trimmed = name.trim();
  if (!trimmed) return '';
  const alias = groupLabelAliases.get(trimmed.toLowerCase());
  if (alias) return alias;
  return trimmed.replace(/\s+models$/i, '').trim() || trimmed;
}

export function normalizeUsage(payload) {
  const groups = payload?.command?.data?.groups;
  if (!Array.isArray(groups)) return null;

  const entries = [];
  for (const group of groups) {
    const groupLabel = formatGroupLabel(group?.name);
    const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
    const sortedBuckets = buckets
      .map((bucket, index) => ({
        bucket,
        index,
        order: windowMeta[String(bucket?.window ?? '').trim().toLowerCase()]?.order ?? 9,
      }))
      .sort((a, b) => a.order - b.order || a.index - b.index);

    for (const { bucket } of sortedBuckets) {
      const remaining = bucket?.remaining_fraction;
      if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) {
        continue;
      }

      const rawWindow = String(bucket?.window ?? '').trim().toLowerCase();
      const meta = Object.hasOwn(windowMeta, rawWindow) ? windowMeta[rawWindow] : null;
      const windowLabel = meta?.label ?? (typeof bucket?.window === 'string' && bucket.window.trim()
        ? bucket.window.trim()
        : typeof bucket?.name === 'string' && bucket.name.trim()
          ? bucket.name.trim()
          : '');
      if (!windowLabel) continue;

      const key = truncate(groupLabel ? `${groupLabel} (${windowLabel})` : windowLabel, maxNameLength);
      if (!key || reservedNames.has(key)) continue;

      const window = {
        usedPercent: clampPercent((1 - remaining) * 100),
      };
      if (meta?.seconds) window.windowSeconds = meta.seconds;

      const resetAt = typeof bucket?.reset_time === 'string' && bucket.reset_time
        ? Date.parse(bucket.reset_time)
        : NaN;
      if (Number.isFinite(resetAt) && resetAt >= 0) {
        window.resetAt = Math.trunc(resetAt);
      }

      entries.push([key, window]);
      if (entries.length >= maxWindows) break;
    }
    if (entries.length >= maxWindows) break;
  }

  if (entries.length === 0) return null;
  return { windows: Object.fromEntries(entries) };
}

export async function resolveAgyBinary(env = process.env, platform = process.platform) {
  const candidates = [];
  if (platform === 'win32') {
    if (env.LOCALAPPDATA) candidates.push(path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'));
    if (env.USERPROFILE) candidates.push(path.join(env.USERPROFILE, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'));
  } else {
    if (env.HOME) {
      candidates.push(path.join(env.HOME, '.local', 'bin', 'agy'));
      candidates.push(path.join(env.HOME, '.agy', 'bin', 'agy'));
    }
    candidates.push('/opt/homebrew/bin/agy', '/usr/local/bin/agy');
  }

  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return platform === 'win32' ? 'agy.exe' : 'agy';
}

function classifyExecError(error) {
  const combined = `${error?.stderr ?? ''}\n${error?.stdout ?? ''}\n${error?.message ?? ''}`;
  if (error?.code === 'ENOENT') {
    return 'Antigravity CLI (agy) was not found. Install it and add it to PATH.';
  }
  if (error?.killed || error?.signal === 'SIGTERM') {
    return 'Antigravity CLI timed out while reading usage.';
  }
  if (/not signed in|agy(?:\.exe)?\s+login|unauthenticated|unauthorized/i.test(combined)) {
    return 'Antigravity CLI is not signed in. Run `agy login` to sign in.';
  }
  const detail = String(error?.stderr || error?.stdout || error?.message || '').trim().split(/\r?\n/)[0];
  return detail ? `Antigravity CLI failed: ${detail}` : 'Antigravity CLI failed while reading usage.';
}

async function killWindowsProcessTree(pid) {
  await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
    timeout: 5_000,
    windowsHide: true,
  }).catch(() => {});
}

export function runHeadlessProcess(conhostPath, args, { cwd, env, timeout }, killTree = killWindowsProcessTree) {
  return new Promise((resolve, reject) => {
    const child = spawn(conhostPath, args, {
      cwd,
      env,
      stdio: 'ignore',
      windowsHide: true,
    });
    let settled = false;
    let timedOut = false;
    let killPromise;
    let timer;

    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };

    if (timeout > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killPromise = Promise.resolve(child.pid ? killTree(child.pid) : undefined)
          .catch(() => {})
          .finally(() => {
            try {
              child.kill('SIGKILL');
            } catch {}
          });
      }, timeout);
    }

    child.once('error', (error) => finish(error));
    child.once('close', async () => {
      if (killPromise) await killPromise;
      if (timedOut) {
        const error = new Error('Antigravity CLI timed out while reading usage.');
        error.killed = true;
        error.signal = 'SIGTERM';
        finish(error);
        return;
      }
      finish(null);
    });
  });
}

function sanitizeEnvValue(value) {
  const text = String(value);
  if (/[\r\n\0"]/.test(text)) {
    throw new Error('Command and arguments must not contain control characters or quotes.');
  }
  return text;
}

// Wrap agy.exe in a headless conhost session on Windows so its console allocation does not flash a window.
// Pass binary and args via Unicode environment variables and use relative ASCII output files in cwd
// so non-ASCII user profiles or TEMP paths are not corrupted by cmd.exe OEM codepage parsing.
export async function execFileWindowsHeadless(
  binary,
  args,
  options = {},
  { runProcess = runHeadlessProcess, fallbackExec = execFileAsync, tmpdir = os.tmpdir } = {}
) {
  const tempDir = await fs.mkdtemp(path.join(tmpdir(), 'antigravity-usage-'));
  const runCmdPath = path.join(tempDir, 'run.cmd');
  const stdoutPath = path.join(tempDir, 'stdout.txt');
  const stderrPath = path.join(tempDir, 'stderr.txt');
  const codePath = path.join(tempDir, 'code.txt');
  const winDir = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
  const conhostPath = path.join(winDir, 'System32', 'conhost.exe');
  const cmdPath = process.env.ComSpec || path.join(winDir, 'System32', 'cmd.exe');

  try {
    const cleanBinary = sanitizeEnvValue(binary);
    const cleanArgs = args.map(sanitizeEnvValue);
    const env = { ...(options.env ?? process.env), _AGY_BIN: cleanBinary };
    const argRefs = cleanArgs.map((arg, index) => {
      const key = `_AGY_A${index}`;
      env[key] = arg;
      return `"%${key}%"`;
    });

    const isBatch = /\.(?:cmd|bat)$/i.test(cleanBinary);
    const invokePrefix = isBatch ? 'call "%_AGY_BIN%"' : '"%_AGY_BIN%"';
    const commandLine = [invokePrefix, ...argRefs].join(' ');
    const script = [
      '@echo off',
      'setlocal DisableDelayedExpansion',
      `${commandLine} > stdout.txt 2> stderr.txt`,
      '> code.txt echo %ERRORLEVEL%',
      '',
    ].join('\r\n');
    await fs.writeFile(runCmdPath, script, 'utf8');

    try {
      await runProcess(conhostPath, ['--headless', cmdPath, '/d', '/c', 'run.cmd'], {
        cwd: tempDir,
        env,
        timeout: options.timeout,
      });
    } catch (error) {
      if (error?.killed || error?.signal === 'SIGTERM') {
        throw error;
      }
      return await fallbackExec(binary, args, options);
    }

    const codeStat = await fs.stat(codePath).catch(() => null);
    if (!codeStat) {
      return await fallbackExec(binary, args, options);
    }

    const [stdoutStat, stderrStat] = await Promise.all([
      fs.stat(stdoutPath).catch(() => null),
      fs.stat(stderrPath).catch(() => null),
    ]);
    if (options.maxBuffer && ((stdoutStat?.size ?? 0) > options.maxBuffer || (stderrStat?.size ?? 0) > options.maxBuffer)) {
      const error = new Error('stdout/stderr maxBuffer length exceeded');
      error.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      throw error;
    }

    const [stdout, stderr, codeRaw] = await Promise.all([
      fs.readFile(stdoutPath, 'utf8').catch(() => ''),
      fs.readFile(stderrPath, 'utf8').catch(() => ''),
      fs.readFile(codePath, 'utf8').catch(() => ''),
    ]);

    const code = Number.parseInt(codeRaw.trim(), 10);
    if (code === 9009) {
      const error = new Error(`spawn ${binary} ENOENT`);
      error.code = 'ENOENT';
      error.stdout = stdout;
      error.stderr = stderr;
      throw error;
    }
    if (!Number.isInteger(code) || code !== 0) {
      const error = new Error(`Command failed with exit code ${Number.isInteger(code) ? code : 'unknown'}`);
      error.code = Number.isInteger(code) ? code : undefined;
      error.stdout = stdout;
      error.stderr = stderr;
      throw error;
    }

    return { stdout, stderr };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function defaultExec(binary, args, options, platform = process.platform) {
  if (platform === 'win32') {
    return execFileWindowsHeadless(binary, args, options);
  }
  return execFileAsync(binary, args, options);
}

export async function readUsage({ exec = defaultExec, resolveBinary = resolveAgyBinary } = {}) {
  const binary = await resolveBinary();
  let stdout;
  try {
    ({ stdout } = await exec(binary, ['usage', '--json'], {
      timeout: agyTimeoutMs,
      maxBuffer: maxBufferBytes,
      windowsHide: true,
    }));
  } catch (error) {
    return failure(classifyExecError(error));
  }

  let payload;
  try {
    payload = JSON.parse(stdout);
  } catch {
    return failure('Antigravity CLI returned invalid JSON for usage.');
  }

  if (payload?.status && payload.status !== 'SUCCESS') {
    const message = typeof payload?.response === 'string' && payload.response.trim()
      ? payload.response.trim()
      : `Antigravity CLI returned status ${payload.status}.`;
    return failure(message);
  }

  const usage = normalizeUsage(payload);
  if (!usage) return failure('Antigravity CLI returned an unrecognized usage response.');
  return { ok: true, configured: true, usage };
}

function send(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

export async function handleRequest(request, response, token, deps) {
  if (request.headers.authorization !== `Bearer ${token}`) {
    return send(response, 401, { error: 'Unauthorized' });
  }
  if (request.method === 'GET' && request.url === '/health') return send(response, 200, { ok: true });
  if (request.method !== 'POST' || request.url !== '/quota') return send(response, 404, { error: 'Not found' });

  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 65_536) return send(response, 413, { error: 'Request too large' });
    chunks.push(chunk);
  }

  let call;
  try {
    call = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return send(response, 400, { error: 'Invalid JSON' });
  }

  if (
    call?.v !== 1 ||
    typeof call.requestId !== 'string' ||
    call.requestId.length === 0 ||
    call.method !== 'usage.read' ||
    call.provider !== providerId ||
    !call.input?.credentials ||
    typeof call.input.credentials !== 'object' ||
    Array.isArray(call.input.credentials)
  ) {
    return send(response, 400, { error: 'Invalid usage request' });
  }

  const data = await readUsage(deps);
  send(response, 200, { ok: true, data });
}

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const token = process.env.OPENCHAMBER_SERVICE_TOKEN;
if (port && token) {
  http.createServer((request, response) => {
    handleRequest(request, response, token).catch(() => {
      if (!response.headersSent) send(response, 500, { error: 'Could not read Antigravity usage' });
    });
  }).listen(port, '127.0.0.1');
}
