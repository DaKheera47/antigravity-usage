import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import test from 'node:test';
import { execFileWindowsHeadless, handleRequest, normalizeUsage, quoteCmdArg, readUsage } from './service.js';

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

test('quoteCmdArg escapes percent signs and strips embedded quotes', () => {
  assert.equal(quoteCmdArg('C:\\Program Files\\agy"test%PATH%.exe'), '"C:\\Program Files\\agytest%%PATH%%.exe"');
});

test('execFileWindowsHeadless captures stdout and maps exit code 9009 to ENOENT', async () => {
  const parseTargets = async (cmdPath) => {
    const script = await fs.readFile(cmdPath, 'utf8');
    const [, execLine, codeLine] = script.split('\r\n');
    const outMatch = execLine.match(/> "([^"]+)" 2> "([^"]+)"$/);
    const codeMatch = codeLine.match(/^> "([^"]+)" echo %ERRORLEVEL%$/);
    return { stdoutPath: outMatch[1], stderrPath: outMatch[2], codePath: codeMatch[1] };
  };

  const okResult = await execFileWindowsHeadless('agy.exe', ['usage', '--json'], { windowsHide: true }, async (_bin, args) => {
    const { stdoutPath, stderrPath, codePath } = await parseTargets(args[4]);
    await fs.writeFile(stdoutPath, '{"ok":true}', 'utf8');
    await fs.writeFile(stderrPath, '', 'utf8');
    await fs.writeFile(codePath, '0\r\n', 'utf8');
  });
  assert.equal(okResult.stdout, '{"ok":true}');

  await assert.rejects(
    () =>
      execFileWindowsHeadless('agy.exe', ['usage', '--json'], { windowsHide: true }, async (_bin, args) => {
        const { stdoutPath, stderrPath, codePath } = await parseTargets(args[4]);
        await fs.writeFile(stdoutPath, '', 'utf8');
        await fs.writeFile(stderrPath, "'agy.exe' is not recognized", 'utf8');
        await fs.writeFile(codePath, '9009\r\n', 'utf8');
      }),
    (err) => err.code === 'ENOENT'
  );
});
