import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileWindowsHeadless, handleRequest, normalizeUsage, readUsage, runHeadlessProcess } from './service.js';

const samplePayload = {
  conversation_id: '',
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.75,
              reset_time: '2026-12-21T10:55:18Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.9,
              reset_time: '2026-12-14T15:55:18Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.944,
              reset_time: '2026-12-17T23:24:56Z',
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
};

test('normalizeUsage orders 5h before weekly and maps fractions to usedPercent', () => {
  const usage = normalizeUsage(samplePayload);
  assert.ok(usage);
  assert.deepEqual(Object.keys(usage.windows), [
    'Gemini (5h)',
    'Gemini (Weekly)',
    'Claude & GPT (5h)',
    'Claude & GPT (Weekly)',
  ]);

  assert.equal(Math.round(usage.windows['Gemini (5h)'].usedPercent), 10);
  assert.equal(usage.windows['Gemini (5h)'].windowSeconds, 18_000);
  assert.equal(usage.windows['Gemini (5h)'].resetAt, Date.parse('2026-12-14T15:55:18Z'));

  assert.equal(Math.round(usage.windows['Gemini (Weekly)'].usedPercent), 25);
  assert.equal(usage.windows['Gemini (Weekly)'].windowSeconds, 604_800);

  assert.equal(usage.windows['Claude & GPT (5h)'].usedPercent, 0);
  assert.equal('resetAt' in usage.windows['Claude & GPT (5h)'], false);

  assert.equal(Number(usage.windows['Claude & GPT (Weekly)'].usedPercent.toFixed(1)), 5.6);
});

test('readUsage returns clear error when CLI is not signed in', async () => {
  const result = await readUsage({
    resolveBinary: async () => 'agy',
    exec: async () => {
      const err = new Error('Command failed');
      err.stderr = "Error: not signed in; run 'agy.exe login' to sign in";
      throw err;
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.configured, true);
  assert.match(result.error, /not signed in/i);
  assert.equal(result.usage, null);
});

test('readUsage returns clear error when CLI is missing', async () => {
  const result = await readUsage({
    resolveBinary: async () => 'agy',
    exec: async () => {
      const err = new Error('spawn agy ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.configured, true);
  assert.match(result.error, /not found/i);
});

test('HTTP /health and /quota enforce bearer token and wire format', async () => {
  const token = 'test-secret-token';
  const server = http.createServer((req, res) => {
    handleRequest(req, res, token, {
      resolveBinary: async () => 'agy',
      exec: async () => ({ stdout: JSON.stringify(samplePayload) }),
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const unauth = await fetch(`${baseUrl}/health`);
    assert.equal(unauth.status, 401);

    const health = await fetch(`${baseUrl}/health`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });

    const quota = await fetch(`${baseUrl}/quota`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        v: 1,
        requestId: 'req-1',
        method: 'usage.read',
        provider: 'ext-antigravity-usage',
        input: { credentials: {} },
      }),
    });
    assert.equal(quota.status, 200);
    const body = await quota.json();
    assert.equal(body.ok, true);
    assert.equal(body.data.ok, true);
    assert.equal(body.data.configured, true);
    assert.equal(Object.keys(body.data.usage.windows).length, 4);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('execFileWindowsHeadless uses ASCII run.cmd with env args and cleans tempDir', async () => {
  let capturedDir;
  const result = await execFileWindowsHeadless(
    'C:\\Users\\测试 & %\\agy.exe',
    ['usage', '--json'],
    { timeout: 5000, maxBuffer: 1024 },
    {
      runProcess: async (_conhost, args, { cwd, env }) => {
        capturedDir = cwd;
        assert.equal(args[4], 'run.cmd');
        assert.equal(env._AGY_BIN, 'C:\\Users\\测试 & %\\agy.exe');
        assert.equal(env._AGY_A0, 'usage');
        assert.equal(env._AGY_A1, '--json');
        const script = await fs.readFile(path.join(cwd, 'run.cmd'), 'utf8');
        assert.match(script, /^@echo off\r\nsetlocal DisableDelayedExpansion\r\n"%_AGY_BIN%" "%_AGY_A0%" "%_AGY_A1%" > stdout\.txt 2> stderr\.txt/);
        await fs.writeFile(path.join(cwd, 'stdout.txt'), '{"ok":true}', 'utf8');
        await fs.writeFile(path.join(cwd, 'stderr.txt'), '', 'utf8');
        await fs.writeFile(path.join(cwd, 'code.txt'), '0\r\n', 'utf8');
      },
    }
  );
  assert.equal(result.stdout, '{"ok":true}');
  await assert.rejects(() => fs.stat(capturedDir));
});

test('execFileWindowsHeadless maps 9009 to ENOENT and preserves non-zero stderr', async () => {
  await assert.rejects(
    () =>
      execFileWindowsHeadless('agy.exe', ['usage', '--json'], {}, {
        runProcess: async (_conhost, _args, { cwd }) => {
          await fs.writeFile(path.join(cwd, 'stdout.txt'), '', 'utf8');
          await fs.writeFile(path.join(cwd, 'stderr.txt'), "'agy.exe' is not recognized", 'utf8');
          await fs.writeFile(path.join(cwd, 'code.txt'), '9009\r\n', 'utf8');
        },
      }),
    (err) => err.code === 'ENOENT'
  );

  await assert.rejects(
    () =>
      execFileWindowsHeadless('agy.exe', ['usage', '--json'], {}, {
        runProcess: async (_conhost, _args, { cwd }) => {
          await fs.writeFile(path.join(cwd, 'stdout.txt'), '', 'utf8');
          await fs.writeFile(path.join(cwd, 'stderr.txt'), 'not signed in', 'utf8');
          await fs.writeFile(path.join(cwd, 'code.txt'), '1\r\n', 'utf8');
        },
      }),
    (err) => err.code === 1 && err.stderr === 'not signed in'
  );
});

test('execFileWindowsHeadless checks maxBuffer before reading and rejects control chars', async () => {
  await assert.rejects(
    () =>
      execFileWindowsHeadless('agy.exe', ['usage', '--json'], { maxBuffer: 8 }, {
        runProcess: async (_conhost, _args, { cwd }) => {
          await fs.writeFile(path.join(cwd, 'stdout.txt'), '0123456789', 'utf8');
          await fs.writeFile(path.join(cwd, 'stderr.txt'), '', 'utf8');
          await fs.writeFile(path.join(cwd, 'code.txt'), '0\r\n', 'utf8');
        },
      }),
    (err) => err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
  );

  await assert.rejects(
    () => execFileWindowsHeadless('agy.exe', ['usage\nwhoami'], {}, { runProcess: async () => {} }),
    /control characters/i
  );
});

test('execFileWindowsHeadless falls back when conhost fails or produces no code file, but not on timeout', async () => {
  let fallbackCalls = 0;
  const fallbackResult = await execFileWindowsHeadless('agy.exe', ['usage', '--json'], {}, {
    runProcess: async () => {
      const err = new Error('spawn conhost.exe ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
    fallbackExec: async () => {
      fallbackCalls += 1;
      return { stdout: '{"fallback":1}', stderr: '' };
    },
  });
  assert.equal(fallbackCalls, 1);
  assert.equal(fallbackResult.stdout, '{"fallback":1}');

  const silentExitFallback = await execFileWindowsHeadless('agy.exe', ['usage', '--json'], {}, {
    runProcess: async () => {},
    fallbackExec: async () => {
      fallbackCalls += 1;
      return { stdout: '{"fallback":2}', stderr: '' };
    },
  });
  assert.equal(fallbackCalls, 2);
  assert.equal(silentExitFallback.stdout, '{"fallback":2}');

  await assert.rejects(
    () =>
      execFileWindowsHeadless('agy.exe', ['usage', '--json'], { timeout: 50 }, {
        runProcess: async () => {
          const err = new Error('timed out');
          err.killed = true;
          err.signal = 'SIGTERM';
          throw err;
        },
        fallbackExec: async () => {
          fallbackCalls += 1;
          return { stdout: '', stderr: '' };
        },
      }),
    (err) => err.killed === true
  );
  assert.equal(fallbackCalls, 2);
});

test('runHeadlessProcess invokes killTree on timeout', async () => {
  const killedPids = [];
  await assert.rejects(
    () =>
      runHeadlessProcess(
        process.execPath,
        ['-e', 'setTimeout(() => {}, 5000)'],
        { cwd: os.tmpdir(), env: process.env, timeout: 50 },
        async (pid) => {
          killedPids.push(pid);
          try {
            process.kill(pid, 'SIGKILL');
          } catch {}
        }
      ),
    (err) => err.killed === true && err.signal === 'SIGTERM'
  );
  assert.equal(killedPids.length, 1);
  assert.equal(typeof killedPids[0], 'number');
});
