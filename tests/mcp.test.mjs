import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const SERVER_ENTRY = path.resolve(import.meta.dirname, '..', 'dist', 'index.js');

const TEST_VIDEO_ID = '11111111-2222-3333-4444-555555555555';
const EVIL_VIDEO_ID = '99999999-8888-7777-6666-555555555555';
const TEST_SHORT_ID = 'abc123';
const TEST_STEM = 'marble-pedestal-luxury-loop_1080x1920_9x16_ID-abc123';
const MOCK_MP4_BYTES = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');

const MOCK_SIDECAR = {
  schema_version: 'berryae.sidecar.v1',
  provider: 'BerryAE',
  url: 'https://berryae.com',
  original_filename: `${TEST_STEM}.mp4`,
  canonical_stem: TEST_STEM,
  title: 'Marble Pedestal Luxury Loop',
  description: 'Minimalist marble pedestal under warm rim lighting.',
  technical: {
    aspect_ratio: '9:16',
    resolution: '1080p',
    fps: 30,
    duration_sec: 8,
    file_size_bytes: MOCK_MP4_BYTES.length,
  },
  taxonomy: {
    category_1: 'marble-pedestals',
    categories: ['marble-pedestals'],
    keywords: ['marble', 'pedestal', 'luxury'],
  },
  cinematography: {
    camera_movement: 'Slow Push In',
    lighting_style: 'Warm Rim Lighting',
  },
  ai_context_summary: 'Commercial 1080p 9:16 luxury marble pedestal backdrop loop.',
};

const MOCK_VIDEO = {
  id: TEST_VIDEO_ID,
  short_id: TEST_SHORT_ID,
  original_filename: `${TEST_STEM}.mp4`,
  canonical_stem: TEST_STEM,
  title: 'Marble Pedestal Luxury Loop',
  is_free_tier: false,
  is_downloaded: false,
  preview_url: 'https://cdn.berryae.com/previews/test.mp4',
  created_at: '2026-12-01T00:00:00Z',
  resolution: '1080p',
  aspect_ratio: '9:16',
  fps: 30,
  duration_sec: 8,
  file_size_bytes: MOCK_MP4_BYTES.length,
  category_1: 'marble-pedestals',
  ai_context_summary: MOCK_SIDECAR.ai_context_summary,
};

function parseToolJson(result) {
  assert.ok(Array.isArray(result.content) && result.content.length > 0, 'Expected content array');
  const first = result.content[0];
  assert.equal(first.type, 'text');
  return JSON.parse(first.text);
}

async function createConnectedClient(envOverrides = {}) {
  const cleanEnv = {
    PATH: process.env.PATH ?? '',
    HOME: envOverrides.HOME ?? os.tmpdir(),
    ...envOverrides,
  };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: cleanEnv,
    stderr: 'pipe',
  });

  const stderrChunks = [];
  if (transport.stderr) {
    transport.stderr.on('data', (chunk) => {
      stderrChunks.push(chunk.toString('utf8'));
    });
  }

  let transportErrors = [];
  transport.onerror = (err) => {
    transportErrors.push(err);
  };

  const client = new Client(
    { name: 'berryae-mcp-test-client', version: '0.1.0' },
    { capabilities: {} }
  );
  await client.connect(transport);

  return {
    client,
    transport,
    getStderr: () => stderrChunks.join(''),
    getTransportErrors: () => transportErrors,
    close: async () => {
      await client.close();
      await transport.close();
    },
  };
}

describe('@berryae/mcp stdio integration tests', () => {
  let server;
  let baseUrl;
  let tmpRoot;
  let downloadPostCount = 0;
  let lastSearchQuery = '';
  let lastUserAgent = '';
  let lastAuthHeader = '';

  before(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'berryae-mcp-test-'));

    server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      lastUserAgent = String(req.headers['user-agent'] ?? '');
      lastAuthHeader = String(req.headers['authorization'] ?? '');

      if (req.method === 'GET' && url.pathname === '/api/v1/categories') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            total_videos: 6141,
            free_tier_count: 39,
            easy_categories: [
              {
                slug: 'marble-pedestals',
                label: 'Marble & Pedestals',
                count: 201,
                free_count: 2,
                count_9_16: 180,
                category_1_slugs: ['marble-pedestals'],
              },
            ],
            canonical_categories: [
              {
                slug: 'marble-pedestals',
                label: 'Marble Pedestals',
                count: 201,
                easy_category: 'marble-pedestals',
              },
            ],
            resolutions: { '720p': 3301, '1080p': 2837, '4k': 3 },
            aspect_ratios: { '9:16': 5100, '16:9': 1041 },
          })
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/videos') {
        lastSearchQuery = url.search;
        const idsParam = url.searchParams.get('ids');
        const videos =
          idsParam && idsParam.includes(EVIL_VIDEO_ID)
            ? [{ ...MOCK_VIDEO, id: EVIL_VIDEO_ID, canonical_stem: '../../etc/evil' }]
            : [MOCK_VIDEO];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            total: videos.length,
            limit: Number(url.searchParams.get('limit') ?? 10),
            offset: Number(url.searchParams.get('offset') ?? 0),
            search_mode_used: url.searchParams.get('search_mode') === 'keyword' ? 'keyword' : 'hybrid',
            videos,
          })
        );
        return;
      }

      if (req.method === 'GET' && url.pathname.startsWith('/api/v1/videos/')) {
        const key = decodeURIComponent(url.pathname.slice('/api/v1/videos/'.length));
        if (key === TEST_VIDEO_ID || key === TEST_SHORT_ID || key === TEST_STEM) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              video: MOCK_VIDEO,
              sidecar_metadata: MOCK_SIDECAR,
            })
          );
          return;
        }
        if (key === EVIL_VIDEO_ID) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              video: { ...MOCK_VIDEO, id: EVIL_VIDEO_ID, canonical_stem: '../../etc/evil' },
              sidecar_metadata: { ...MOCK_SIDECAR, canonical_stem: '../../etc/evil' },
            })
          );
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error_code: 'VIDEO_NOT_FOUND', message: 'Not found' }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/me') {
        if (req.headers.authorization !== 'Bearer berryae_live_test_mock_token') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error_code: 'INVALID_API_KEY', message: 'Invalid key' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            user_id: '00000000-0000-0000-0000-000000000001',
            key_prefix: 'berryae_live_test',
            tier: 'tier_2',
            is_active_pass: true,
            credits: { total: 3000, used: 12, remaining: 2988 },
            expires_at: '2027-12-27T00:00:00Z',
            fair_use: {
              used_24h: 2,
              limit_24h: 300,
              used_72h: 5,
              limit_72h: 650,
              is_throttled: false,
            },
            free_downloads_used: 0,
            free_tier_pool_size: 39,
          })
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/download') {
        downloadPostCount += 1;
        if (req.headers.authorization !== 'Bearer berryae_live_test_mock_token') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error_code: 'INVALID_API_KEY', message: 'Invalid key' }));
          return;
        }

        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const format = body.format ?? 'both';

        if (body.video_id === EVIL_VIDEO_ID) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              video_id: EVIL_VIDEO_ID,
              canonical_stem: '../../etc/evil',
              format,
              reused_lease: false,
              expires_in_seconds: 60,
              mp4_url: `${baseUrl}/mock-r2/evil.mp4`,
              sidecar_metadata: { ...MOCK_SIDECAR, canonical_stem: '../../etc/evil' },
              remaining_credits: 2987,
            })
          );
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            video_id: TEST_VIDEO_ID,
            canonical_stem: TEST_STEM,
            format,
            reused_lease: false,
            expires_in_seconds: 60,
            mp4_url: `${baseUrl}/mock-r2/${TEST_STEM}.mp4`,
            json_url: `${baseUrl}/api/v1/sidecar?id=${TEST_VIDEO_ID}`,
            sidecar_metadata: MOCK_SIDECAR,
            remaining_credits: 2987,
          })
        );
        return;
      }

      if (req.method === 'GET' && url.pathname.startsWith('/mock-r2/')) {
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        res.end(MOCK_MP4_BYTES);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error_code: 'NOT_FOUND', message: 'Unknown route' }));
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  test('listTools exposes all 5 tools with schemas and annotations, and zero stdout pollution', async () => {
    const emptyHome = path.join(tmpRoot, 'empty-home-1');
    await fs.mkdir(emptyHome, { recursive: true });
    const conn = await createConnectedClient({
      HOME: emptyHome,
      BERRYAE_BASE_URL: baseUrl,
    });

    try {
      const { tools } = await conn.client.listTools();
      const names = tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        'berryae_categories',
        'berryae_download',
        'berryae_inspect',
        'berryae_search',
        'berryae_whoami',
      ]);

      const byName = new Map(tools.map((t) => [t.name, t]));
      assert.equal(byName.get('berryae_categories').annotations.readOnlyHint, true);
      assert.equal(byName.get('berryae_search').annotations.readOnlyHint, true);
      assert.equal(byName.get('berryae_inspect').annotations.readOnlyHint, true);
      assert.equal(byName.get('berryae_whoami').annotations.readOnlyHint, true);
      assert.equal(byName.get('berryae_download').annotations.readOnlyHint, false);
      assert.equal(byName.get('berryae_download').annotations.destructiveHint, false);
      assert.equal(byName.get('berryae_download').annotations.idempotentHint, true);

      assert.equal(conn.getTransportErrors().length, 0);
    } finally {
      await conn.close();
    }

    // Raw stdout framing check: every stdout line must be valid JSON-RPC 2.0
    const rawLines = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [SERVER_ENTRY], {
        env: { PATH: process.env.PATH ?? '', HOME: emptyHome, BERRYAE_BASE_URL: baseUrl },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (d) => {
        out += d.toString('utf8');
        if (out.includes('\n')) {
          child.stdin.end();
        }
      });
      child.on('error', reject);
      child.on('close', () => {
        resolve(out.split('\n').filter((line) => line.trim().length > 0));
      });
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'raw-check', version: '0.1.0' },
          },
        })}\n`
      );
    });

    assert.ok(rawLines.length >= 1, 'Expected at least 1 JSON-RPC response line on stdout');
    for (const line of rawLines) {
      const msg = JSON.parse(line);
      assert.equal(msg.jsonrpc, '2.0');
    }
  });

  test('categories, search, inspect, and unauthenticated whoami work cleanly', async () => {
    const emptyHome = path.join(tmpRoot, 'empty-home-2');
    await fs.mkdir(emptyHome, { recursive: true });
    const conn = await createConnectedClient({
      HOME: emptyHome,
      BERRYAE_BASE_URL: baseUrl,
    });

    try {
      const catRes = await conn.client.callTool({
        name: 'berryae_categories',
        arguments: { include_canonical: true },
      });
      assert.notEqual(catRes.isError, true);
      const catData = parseToolJson(catRes);
      assert.equal(catData.ok, true);
      assert.equal(catData.total_videos, 6141);
      assert.equal(catData.canonical_categories.length, 1);
      assert.equal(lastUserAgent, 'berryae-mcp/0.1.1');
      assert.equal(conn.client.getServerVersion()?.version, '0.1.1');

      const searchRes = await conn.client.callTool({
        name: 'berryae_search',
        arguments: {
          query: 'marble',
          easy: 'marble-pedestals',
          mode: 'lexical',
          resolution: '1080p',
          aspect: '9:16',
          limit: 5,
        },
      });
      assert.notEqual(searchRes.isError, true);
      const searchData = parseToolJson(searchRes);
      assert.equal(searchData.ok, true);
      assert.equal(searchData.search_mode_used, 'keyword');
      assert.match(lastSearchQuery, /search_mode=keyword/);
      assert.equal(searchData.clips[0].id, TEST_VIDEO_ID);
      assert.equal(searchData.clips[0].is_free, false);

      const inspectRes = await conn.client.callTool({
        name: 'berryae_inspect',
        arguments: { id: TEST_SHORT_ID, include_sidecar: true },
      });
      assert.notEqual(inspectRes.isError, true);
      const inspectData = parseToolJson(inspectRes);
      assert.equal(inspectData.video.id, TEST_VIDEO_ID);
      assert.equal(inspectData.sidecar_metadata.schema_version, 'berryae.sidecar.v1');

      const whoamiErrRes = await conn.client.callTool({
        name: 'berryae_whoami',
        arguments: {},
      });
      assert.equal(whoamiErrRes.isError, true);
      const whoamiErr = parseToolJson(whoamiErrRes);
      assert.equal(whoamiErr.ok, false);
      assert.equal(whoamiErr.error_code, 'MISSING_API_KEY');
      assert.match(whoamiErr.guidance, /BERRYAE_API_KEY/);

      // Ensure server stays healthy after returning isError
      const catAgain = await conn.client.callTool({
        name: 'berryae_categories',
        arguments: {},
      });
      assert.notEqual(catAgain.isError, true);
      assert.equal(conn.getTransportErrors().length, 0);
    } finally {
      await conn.close();
    }
  });

  test('authenticated whoami, shared ~/.berryae/config.json fallback, dry_run, real download, skip_existing, and path-traversal guard', async () => {
    const outDir = path.join(tmpRoot, 'downloads');
    const sharedHome = path.join(tmpRoot, 'shared-cli-home');
    await fs.mkdir(path.join(sharedHome, '.berryae'), { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(sharedHome, '.berryae', 'config.json'),
      JSON.stringify({ api_key: 'berryae_live_test_mock_token' }),
      { mode: 0o600 }
    );

    // 1. Verify ~/.berryae/config.json fallback when BERRYAE_API_KEY env is unset
    const fallbackConn = await createConnectedClient({
      HOME: sharedHome,
      BERRYAE_BASE_URL: baseUrl,
    });
    try {
      const meFallback = await fallbackConn.client.callTool({
        name: 'berryae_whoami',
        arguments: {},
      });
      assert.notEqual(meFallback.isError, true);
      const meData = parseToolJson(meFallback);
      assert.equal(meData.auth_source, 'config');
      assert.equal(meData.tier, 'tier_2');
      assert.equal(meData.credits.remaining, 2988);
    } finally {
      await fallbackConn.close();
    }

    // 2. Verify BERRYAE_API_KEY env auth + dry_run + atomic download + skip_existing + traversal guard
    const emptyHome = path.join(tmpRoot, 'empty-home-3');
    await fs.mkdir(emptyHome, { recursive: true });
    const conn = await createConnectedClient({
      HOME: emptyHome,
      BERRYAE_BASE_URL: baseUrl,
      BERRYAE_API_KEY: 'berryae_live_test_mock_token',
      BERRYAE_OUT_DIR: outDir,
    });

    try {
      const meRes = await conn.client.callTool({
        name: 'berryae_whoami',
        arguments: {},
      });
      assert.notEqual(meRes.isError, true);
      const meData = parseToolJson(meRes);
      assert.equal(meData.auth_source, 'env');
      assert.equal(lastAuthHeader, 'Bearer berryae_live_test_mock_token');

      // dry_run=true -> ZERO POST /api/v1/download calls
      const beforeDryRun = downloadPostCount;
      const dryRes = await conn.client.callTool({
        name: 'berryae_download',
        arguments: {
          ids: [TEST_VIDEO_ID, TEST_VIDEO_ID],
          format: 'both',
          dry_run: true,
        },
      });
      assert.notEqual(dryRes.isError, true);
      const dryData = parseToolJson(dryRes);
      assert.equal(downloadPostCount, beforeDryRun);
      assert.equal(dryData.dry_run, true);
      assert.equal(dryData.total_clips, 1);
      assert.equal(dryData.estimated_credits, 1);

      // Real mock download (format: "both") -> atomic .mp4 + berryae.sidecar.v1 .json
      const dlRes = await conn.client.callTool({
        name: 'berryae_download',
        arguments: {
          ids: [TEST_VIDEO_ID],
          output_dir: outDir,
          format: 'both',
        },
      });
      assert.notEqual(dlRes.isError, true);
      const dlData = parseToolJson(dlRes);
      assert.equal(dlData.ok, true);
      assert.equal(dlData.summary.downloaded, 1);
      assert.equal(dlData.remaining_credits, 2987);
      assert.equal(downloadPostCount, beforeDryRun + 1);

      const mp4Path = path.join(outDir, `${TEST_STEM}.mp4`);
      const jsonPath = path.join(outDir, `${TEST_STEM}.json`);
      const mp4Buf = await fs.readFile(mp4Path);
      assert.deepEqual(mp4Buf, MOCK_MP4_BYTES);
      const writtenSidecar = JSON.parse(await fs.readFile(jsonPath, 'utf8'));
      assert.equal(writtenSidecar.schema_version, 'berryae.sidecar.v1');

      // Verify zero leftover .part files
      const entries = await fs.readdir(outDir);
      assert.equal(
        entries.some((e) => e.endsWith('.part')),
        false
      );

      // skip_existing=true -> 0 additional POST /api/v1/download calls
      const beforeSkip = downloadPostCount;
      const skipRes = await conn.client.callTool({
        name: 'berryae_download',
        arguments: {
          ids: [TEST_VIDEO_ID],
          output_dir: outDir,
          format: 'both',
          skip_existing: true,
        },
      });
      assert.notEqual(skipRes.isError, true);
      const skipData = parseToolJson(skipRes);
      assert.equal(skipData.summary.skipped, 1);
      assert.equal(downloadPostCount, beforeSkip);

      // Path traversal rejection on malicious canonical_stem
      const evilRes = await conn.client.callTool({
        name: 'berryae_download',
        arguments: {
          ids: [EVIL_VIDEO_ID],
          output_dir: outDir,
          format: 'both',
        },
      });
      assert.equal(evilRes.isError, true);
      const evilData = parseToolJson(evilRes);
      assert.equal(evilData.ok, false);
      assert.equal(evilData.results[0].error_code, 'UNSAFE_FILENAME');
      assert.equal(conn.getTransportErrors().length, 0);
    } finally {
      await conn.close();
    }
  });

  test('Windows cross-platform path safety and homedir fallback (v0.1.1)', async () => {
    const { resolveSafeOutputPath } = await import('../dist/tools.js');
    const { resolveHomeDir, getCliConfigPath } = await import('../dist/config.js');
    const { MCP_SERVER_VERSION, MCP_USER_AGENT } = await import('../dist/version.js');

    assert.equal(MCP_SERVER_VERSION, '0.1.1');
    assert.equal(MCP_USER_AGENT, 'berryae-mcp/0.1.1');

    // Valid POSIX & Windows paths stay inside target directory
    const validPosix = resolveSafeOutputPath('/tmp/berryae-out', 'clip_001.mp4', path.posix);
    assert.equal(validPosix, '/tmp/berryae-out/clip_001.mp4');

    const validWin = resolveSafeOutputPath('C:\\Users\\creator\\clips', 'clip_001.mp4', path.win32);
    assert.equal(validWin, 'C:\\Users\\creator\\clips\\clip_001.mp4');

    // Reject Windows-style parent traversal, POSIX traversal, drive-letter mismatch, and null bytes
    const blockedCases = [
      ['C:\\Users\\creator\\clips', '..\\outside.mp4', path.win32],
      ['C:\\Users\\creator\\clips', '..\\..\\outside.mp4', path.win32],
      ['C:\\Users\\creator\\clips', 'D:\\other-drive\\outside.mp4', path.win32],
      ['C:\\Users\\creator\\clips', '..', path.win32],
      ['/tmp/berryae-out', '..\\outside.mp4', path.posix],
      ['/tmp/berryae-out', '../outside.mp4', path.posix],
      ['/tmp/berryae-out', '/etc/passwd', path.posix],
      ['/tmp/berryae-out', 'clip\0.mp4', path.posix],
    ];
    for (const [baseDir, candidate, pathMod] of blockedCases) {
      assert.throws(
        () => resolveSafeOutputPath(baseDir, candidate, pathMod),
        (err) => err?.errorCode === 'PATH_TRAVERSAL_BLOCKED',
        `Expected PATH_TRAVERSAL_BLOCKED for ${candidate}`
      );
    }

    // Home directory resolution: honors explicit HOME, falls back cleanly to os.homedir()
    assert.equal(resolveHomeDir({ HOME: '/custom/home' }), '/custom/home');
    assert.equal(resolveHomeDir({ HOME: '' }), os.homedir());
    assert.equal(resolveHomeDir({}), os.homedir());
    assert.equal(
      getCliConfigPath({}),
      path.join(os.homedir(), '.berryae', 'config.json')
    );
  });
});
