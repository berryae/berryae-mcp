import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  BerryAeApiError,
  BerryAeClient,
  buildFallbackSidecar,
  type SidecarMetadataV1,
  type VideoItem,
} from './api.js';
import { ConfigError, resolveRuntimeConfig } from './config.js';
import { MCP_USER_AGENT } from './version.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_DOWNLOAD_CONCURRENCY = 2;

function toolSuccess(payload: Record<string, unknown>) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function toolError(err: unknown) {
  if (err instanceof BerryAeApiError) {
    return {
      isError: true,
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(
            {
              ok: false,
              error_code: err.errorCode,
              ...(typeof err.status === 'number' ? { status: err.status } : {}),
              message: err.message,
              guidance: err.guidance,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (err instanceof ConfigError) {
    return {
      isError: true,
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(
            {
              ok: false,
              error_code: err.errorCode,
              message: err.message,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(
          {
            ok: false,
            error_code: 'INTERNAL_ERROR',
            message: err instanceof Error ? err.message : 'Unexpected tool error.',
          },
          null,
          2
        ),
      },
    ],
  };
}

export function sanitizeOutputStem(rawStem: string): string {
  const cleaned = rawStem.trim();
  if (
    !cleaned ||
    cleaned.includes('..') ||
    cleaned.includes('/') ||
    cleaned.includes('\\') ||
    cleaned.includes('\0')
  ) {
    throw new BerryAeApiError(`Unsafe output filename stem rejected: ${rawStem}`, {
      errorCode: 'UNSAFE_FILENAME',
      guidance: 'Aborting write because the filename stem contained unsafe path characters.',
    });
  }
  const base = path.basename(cleaned);
  if (base !== cleaned || base === '.' || base === '..') {
    throw new BerryAeApiError(`Unsafe output filename stem rejected: ${rawStem}`, {
      errorCode: 'UNSAFE_FILENAME',
      guidance: 'Aborting write because the filename stem resolved outside the base name.',
    });
  }
  return base;
}

export function resolveSafeOutputPath(
  outDirAbs: string,
  filename: string,
  pathMod: Pick<typeof path, 'resolve' | 'relative' | 'isAbsolute' | 'sep'> = path
): string {
  if (!filename || filename.includes('\0')) {
    throw new BerryAeApiError('Filename contains an invalid null byte.', {
      errorCode: 'PATH_TRAVERSAL_BLOCKED',
      guidance: 'Refusing to write to an empty path or a path containing null bytes.',
    });
  }
  if (
    filename === '..' ||
    filename.startsWith('../') ||
    filename.startsWith('..\\') ||
    /^[a-zA-Z]:/.test(filename)
  ) {
    throw new BerryAeApiError(`Refusing to write outside target directory: ${filename}`, {
      errorCode: 'PATH_TRAVERSAL_BLOCKED',
      guidance: 'Resolved output path escaped output_dir.',
    });
  }
  const resolved = pathMod.resolve(outDirAbs, filename);
  const rel = pathMod.relative(outDirAbs, resolved);
  if (
    !rel ||
    rel === '..' ||
    rel.startsWith(`..${pathMod.sep}`) ||
    rel.startsWith('../') ||
    rel.startsWith('..\\') ||
    pathMod.isAbsolute(rel)
  ) {
    throw new BerryAeApiError(`Refusing to write outside target directory: ${filename}`, {
      errorCode: 'PATH_TRAVERSAL_BLOCKED',
      guidance: 'Resolved output path escaped output_dir.',
    });
  }
  return resolved;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<number> {
  const partPath = `${filePath}.part`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    await fs.writeFile(partPath, payload, 'utf8');
    await fs.rename(partPath, filePath);
    return Buffer.byteLength(payload, 'utf8');
  } catch (err) {
    try {
      await fs.unlink(partPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

async function atomicStreamToFile(url: string, destPath: string): Promise<number> {
  const partPath = `${destPath}.part`;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': MCP_USER_AGENT },
      signal: AbortSignal.timeout(120_000),
    });

    if (!res.ok || !res.body) {
      throw new BerryAeApiError(`Failed to stream MP4 asset (HTTP ${res.status}).`, {
        errorCode: 'MEDIA_DOWNLOAD_FAILED',
        status: res.status,
      });
    }

    const nodeReadable = Readable.fromWeb(res.body as unknown as Parameters<typeof Readable.fromWeb>[0]);
    const writeStream = fsSync.createWriteStream(partPath);
    await pipeline(nodeReadable, writeStream);
    await fs.rename(partPath, destPath);
    const stat = await fs.stat(destPath);
    return stat.size;
  } catch (err) {
    try {
      await fs.unlink(partPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

async function resolveVideoMetadataBatch(
  client: BerryAeClient,
  inputs: string[]
): Promise<Map<string, { video: VideoItem; sidecar?: SidecarMetadataV1 }>> {
  const map = new Map<string, { video: VideoItem; sidecar?: SidecarMetadataV1 }>();
  const uuids = inputs.filter((id) => UUID_REGEX.test(id));
  const nonUuids = inputs.filter((id) => !UUID_REGEX.test(id));

  if (uuids.length > 0) {
    try {
      const res = await client.searchVideos({ ids: uuids, limit: uuids.length });
      for (const v of res.videos) {
        map.set(v.id, { video: v });
      }
    } catch {
      // Fallback to individual lookups below if batch fails
    }
  }

  for (const key of [...nonUuids, ...uuids.filter((u) => !map.has(u))]) {
    try {
      const detail = await client.getVideoById(key);
      map.set(key, { video: detail.video, sidecar: detail.sidecar_metadata });
      map.set(detail.video.id, { video: detail.video, sidecar: detail.sidecar_metadata });
    } catch {
      // Handled per-clip by caller
    }
  }

  return map;
}

function mapSearchMode(mode?: 'hybrid' | 'semantic' | 'lexical' | 'keyword'): 'hybrid' | 'keyword' | undefined {
  if (!mode) return undefined;
  if (mode === 'semantic' || mode === 'hybrid') return 'hybrid';
  return 'keyword';
}

export function registerBerryAeTools(server: McpServer): void {
  // 1. berryae_categories
  server.registerTool(
    'berryae_categories',
    {
      title: 'List BerryAE Categories',
      description:
        'List all 30 zero-overlap BerryAE Easy Categories, live catalog clip counts, Free Tier pool size, and resolution/aspect breakdowns. Optionally include all 74 canonical category_1 slugs.',
      inputSchema: z.object({
        include_canonical: z
          .boolean()
          .optional()
          .default(false)
          .describe('Include all 74 canonical category_1 slugs alongside the 30 Easy Categories.'),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ include_canonical }) => {
      try {
        const cfg = await resolveRuntimeConfig();
        const client = new BerryAeClient(cfg.baseUrl, cfg.apiKey);
        const res = await client.getCategories();

        return toolSuccess({
          ok: true,
          total_videos: res.total_videos,
          free_tier_count: res.free_tier_count,
          easy_count: res.easy_categories.length,
          resolutions: res.resolutions,
          aspect_ratios: res.aspect_ratios,
          easy_categories: res.easy_categories,
          ...(include_canonical ? { canonical_categories: res.canonical_categories } : {}),
        });
      } catch (err) {
        return toolError(err);
      }
    }
  );

  // 2. berryae_search
  server.registerTool(
    'berryae_search',
    {
      title: 'Search BerryAE Video Catalog',
      description:
        'Search and filter BerryAE commercial AI stock videos using multilingual hybrid semantic + keyword search, Easy Categories, canonical categories, resolution, aspect ratio, and Free Tier filters. Returns concise clip summaries with ai_context_summary so agents can select clips at $0 Vision tokens.',
      inputSchema: z.object({
        query: z
          .string()
          .trim()
          .max(200)
          .optional()
          .describe('Multilingual natural-language or keyword search query (mood, lighting, motion, subject).'),
        easy: z
          .string()
          .trim()
          .optional()
          .describe('Easy Category slug from berryae_categories (e.g. "marble-pedestals", "liquid-gold-metallic").'),
        category: z
          .string()
          .trim()
          .optional()
          .describe('Canonical micro-taxonomy category slug matching category_1..category_5.'),
        resolution: z
          .enum(['720p', '1080p', '1440p', '2k', '4k'])
          .optional()
          .describe('Filter by video resolution (720p, 1080p, 1440p, 2k, 4k).'),
        aspect: z
          .enum(['9:16', '16:9'])
          .optional()
          .describe('Filter by aspect ratio (9:16 vertical or 16:9 widescreen).'),
        free_only: z
          .boolean()
          .optional()
          .describe('If true, return only Free Tier sample clips.'),
        mode: z
          .enum(['hybrid', 'semantic', 'lexical', 'keyword'])
          .optional()
          .describe('Search mode: hybrid (default; semantic maps to hybrid) or lexical/keyword.'),
        locale: z
          .enum(['en', 'ar', 'tr', 'hi', 'zh', 'ru', 'es'])
          .optional()
          .describe('Locale hint for multilingual keyword fallback (default: en).'),
        download_status: z
          .enum(['all', 'downloaded', 'not_downloaded'])
          .optional()
          .describe('Filter by prior download status (requires BERRYAE_API_KEY).'),
        exclude_downloaded: z
          .boolean()
          .optional()
          .describe('Exclude clips already downloaded by your account (requires BERRYAE_API_KEY).'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .default(10)
          .describe('Maximum number of clips to return (1..50, default: 10).'),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .default(0)
          .describe('Pagination offset (default: 0).'),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const cfg = await resolveRuntimeConfig();
        const client = new BerryAeClient(cfg.baseUrl, cfg.apiKey);
        const res = await client.searchVideos({
          q: args.query,
          easy: args.easy,
          category: args.category,
          resolution: args.resolution,
          aspectRatio: args.aspect,
          freeOnly: args.free_only,
          searchMode: mapSearchMode(args.mode),
          locale: args.locale,
          downloadStatus: args.download_status,
          excludeDownloaded: args.exclude_downloaded,
          limit: args.limit,
          offset: args.offset,
        });

        const clips = res.videos.map((v) => ({
          id: v.id,
          short_id: v.short_id ?? null,
          title: v.title,
          canonical_stem: v.canonical_stem,
          easy_category: v.easy_category ?? args.easy ?? null,
          category_1: v.category_1 ?? null,
          resolution: v.resolution ?? null,
          aspect_ratio: v.aspect_ratio ?? null,
          duration_sec: v.duration_sec ?? null,
          is_free: v.is_free_tier,
          ...(typeof v.is_downloaded === 'boolean' ? { is_downloaded: v.is_downloaded } : {}),
          preview_url: v.preview_url ?? null,
          page_url: `${cfg.baseUrl}/?video=${encodeURIComponent(v.id)}`,
          ...(v.ai_context_summary ? { ai_context_summary: v.ai_context_summary } : {}),
        }));

        return toolSuccess({
          ok: true,
          total: res.total,
          limit: res.limit,
          offset: res.offset,
          returned: clips.length,
          has_more: res.offset + clips.length < res.total,
          search_mode_used: res.search_mode_used ?? 'hybrid',
          clips,
        });
      } catch (err) {
        return toolError(err);
      }
    }
  );

  // 3. berryae_inspect
  server.registerTool(
    'berryae_inspect',
    {
      title: 'Inspect BerryAE Video & Sidecar',
      description:
        'Fetch complete technical specs, 5-level taxonomy, cinematography metadata, and the standardized berryae.sidecar.v1 JSON for a single clip (accepts UUID, short_id, or canonical_stem). Read-only and uses 0 credits.',
      inputSchema: z.object({
        id: z
          .string()
          .trim()
          .min(1)
          .describe('BerryAE video UUID, short_id, or canonical_stem.'),
        include_sidecar: z
          .boolean()
          .optional()
          .default(true)
          .describe('Include the full berryae.sidecar.v1 JSON object (default: true).'),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ id, include_sidecar }) => {
      try {
        const cfg = await resolveRuntimeConfig();
        const client = new BerryAeClient(cfg.baseUrl, cfg.apiKey);
        const detail = await client.getVideoById(id);
        const sidecar = detail.sidecar_metadata ?? buildFallbackSidecar(detail.video, cfg.baseUrl);

        return toolSuccess({
          ok: true,
          video: {
            ...detail.video,
            is_free: detail.video.is_free_tier,
            page_url: `${cfg.baseUrl}/?video=${encodeURIComponent(detail.video.id)}`,
          },
          ...(include_sidecar ? { sidecar_metadata: sidecar } : {}),
        });
      } catch (err) {
        return toolError(err);
      }
    }
  );

  // 4. berryae_whoami
  server.registerTool(
    'berryae_whoami',
    {
      title: 'Check BerryAE Account & Quota',
      description:
        'Verify your BerryAE API key and inspect active pass tier, remaining annual video credits, pass expiry, and rolling 24h/72h fair-use headroom (never exposes email or raw key).',
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () => {
      try {
        const cfg = await resolveRuntimeConfig();
        const client = new BerryAeClient(cfg.baseUrl, cfg.apiKey);
        const me = await client.getMe();

        return toolSuccess({
          ok: true,
          auth_source: cfg.apiKeySource,
          user_id: me.user_id,
          key_prefix: me.key_prefix,
          tier: me.tier,
          is_active_pass: me.is_active_pass,
          credits: me.credits,
          expires_at: me.expires_at,
          fair_use: me.fair_use,
          free_downloads_used: me.free_downloads_used,
          free_tier_pool_size: me.free_tier_pool_size,
        });
      } catch (err) {
        return toolError(err);
      }
    }
  );

  // 5. berryae_download
  server.registerTool(
    'berryae_download',
    {
      title: 'Download BerryAE Videos & Sidecars',
      description:
        'Download 1 to 10 BerryAE commercial video clips (.mp4) and/or Twin .JSON sidecars (berryae.sidecar.v1) atomically into output_dir. Supports dry_run=true for strictly read-only pre-flight checks (0 credits spent) and skip_existing=true to avoid redundant downloads.',
      inputSchema: z.object({
        ids: z
          .array(z.string().trim().min(1))
          .min(1)
          .max(10)
          .describe('Array of 1..10 clip UUIDs, short_ids, or canonical stems (deduplicated).'),
        output_dir: z
          .string()
          .trim()
          .optional()
          .describe('Target directory for downloaded files (defaults to BERRYAE_OUT_DIR or current working directory).'),
        format: z
          .enum(['both', 'mp4', 'json'])
          .optional()
          .default('both')
          .describe('Download format: both (MP4 + berryae.sidecar.v1 JSON), mp4, or json (default: both).'),
        dry_run: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, perform a strictly read-only pre-flight check (0 download calls, 0 credits spent).'),
        skip_existing: z
          .boolean()
          .optional()
          .default(true)
          .describe('Skip clips whose target files already exist on disk (default: true; overridden by overwrite=true).'),
        overwrite: z
          .boolean()
          .optional()
          .default(false)
          .describe('Overwrite existing files on disk (default: false).'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ ids, output_dir, format, dry_run, skip_existing, overwrite }) => {
      try {
        const cfg = await resolveRuntimeConfig();
        const client = new BerryAeClient(cfg.baseUrl, cfg.apiKey);

        if (output_dir && output_dir.includes('\0')) {
          throw new ConfigError('output_dir contains an invalid null byte.', 'INVALID_OUT_DIR');
        }
        const outDirAbs = output_dir ? path.resolve(output_dir) : cfg.defaultOutDir;

        // Deduplicate preserving order
        const uniqueIds: string[] = [];
        const seen = new Set<string>();
        for (const raw of ids) {
          const clean = raw.trim();
          if (clean && !seen.has(clean)) {
            seen.add(clean);
            uniqueIds.push(clean);
          }
        }

        if (uniqueIds.length === 0) {
          throw new BerryAeApiError('No valid clip IDs provided.', {
            errorCode: 'MISSING_VIDEO_ID',
            status: 400,
          });
        }

        // Dry-run: strictly read-only (0 POST /api/v1/download calls, 0 credits spent)
        if (dry_run) {
          const [metaMap, me] = await Promise.all([
            resolveVideoMetadataBatch(client, uniqueIds),
            client.apiKey ? client.getMe().catch(() => null) : Promise.resolve(null),
          ]);

          const results = await Promise.all(
            uniqueIds.map(async (input) => {
              const entry = metaMap.get(input);
              if (!entry) {
                return {
                  input,
                  video_id: null,
                  canonical_stem: null,
                  status: 'error' as const,
                  error_code: 'VIDEO_NOT_FOUND',
                  message: `Clip not found: ${input}`,
                  files: [] as string[],
                  estimated_credits: 0,
                };
              }
              const video = entry.video;
              const safeStem = sanitizeOutputStem(video.canonical_stem);
              const plannedFiles: string[] = [];
              if (format === 'mp4' || format === 'both') {
                plannedFiles.push(resolveSafeOutputPath(outDirAbs, `${safeStem}.mp4`));
              }
              if (format === 'json' || format === 'both') {
                plannedFiles.push(resolveSafeOutputPath(outDirAbs, `${safeStem}.json`));
              }

              const existingChecks = await Promise.all(plannedFiles.map((f) => fileExists(f)));
              const allExist = existingChecks.every(Boolean);
              const wouldSkip = Boolean(skip_existing && !overwrite && allExist);
              const estimatedCredits =
                wouldSkip || format === 'json' || video.is_free_tier || video.is_downloaded === true
                  ? 0
                  : 1;

              return {
                input,
                video_id: video.id,
                canonical_stem: safeStem,
                status: 'dry_run' as const,
                would_skip_existing: wouldSkip,
                resolution: video.resolution ?? null,
                aspect_ratio: video.aspect_ratio ?? null,
                file_size_bytes: video.file_size_bytes ?? null,
                is_free: video.is_free_tier,
                is_downloaded: Boolean(video.is_downloaded),
                estimated_credits: estimatedCredits,
                files: plannedFiles,
              };
            })
          );

          const totalEstimatedCredits = results.reduce((sum, r) => sum + r.estimated_credits, 0);
          return toolSuccess({
            ok: true,
            dry_run: true,
            format,
            output_dir: outDirAbs,
            total_clips: results.length,
            estimated_credits: totalEstimatedCredits,
            ...(me ? { remaining_credits: me.credits.remaining, tier: me.tier } : {}),
            results,
          });
        }

        // Real download requires API key upfront
        if (!client.apiKey) {
          throw new BerryAeApiError(
            'Missing BerryAE API key. Set BERRYAE_API_KEY or run `berryae auth login`.',
            {
              errorCode: 'MISSING_API_KEY',
              status: 401,
            }
          );
        }

        await fs.mkdir(outDirAbs, { recursive: true });

        // Pre-resolve metadata when skip_existing is enabled or non-UUID inputs need resolution
        const preMeta =
          skip_existing || uniqueIds.some((id) => !UUID_REGEX.test(id))
            ? await resolveVideoMetadataBatch(client, uniqueIds)
            : new Map<string, { video: VideoItem; sidecar?: SidecarMetadataV1 }>();

        type ClipDownloadResult = {
          input: string;
          video_id: string | null;
          canonical_stem: string | null;
          status: 'downloaded' | 'skipped' | 'error';
          files: string[];
          bytes: number;
          reused_lease?: boolean;
          remaining_credits?: number;
          error_code?: string;
          message?: string;
        };

        const results: ClipDownloadResult[] = new Array(uniqueIds.length);
        let nextIdx = 0;

        const processOne = async (idx: number): Promise<void> => {
          const input = uniqueIds[idx]!;
          try {
            let videoId = input;
            let knownEntry = preMeta.get(input);

            if (!UUID_REGEX.test(input)) {
              if (!knownEntry) {
                const detail = await client.getVideoById(input);
                knownEntry = { video: detail.video, sidecar: detail.sidecar_metadata };
              }
              videoId = knownEntry.video.id;
            }

            const needMp4 = format === 'mp4' || format === 'both';
            const needJson = format === 'json' || format === 'both';

            // Pre-check skip_existing BEFORE calling POST /api/v1/download
            if (skip_existing && !overwrite && knownEntry?.video.canonical_stem) {
              const safeKnownStem = sanitizeOutputStem(knownEntry.video.canonical_stem);
              const mp4Target = resolveSafeOutputPath(outDirAbs, `${safeKnownStem}.mp4`);
              const jsonTarget = resolveSafeOutputPath(outDirAbs, `${safeKnownStem}.json`);
              const mp4Ready = !needMp4 || (await fileExists(mp4Target));
              const jsonReady = !needJson || (await fileExists(jsonTarget));

              if (mp4Ready && jsonReady) {
                const existingFiles: string[] = [];
                let totalBytes = 0;
                if (needMp4) {
                  existingFiles.push(mp4Target);
                  totalBytes += (await fs.stat(mp4Target)).size;
                }
                if (needJson) {
                  existingFiles.push(jsonTarget);
                  totalBytes += (await fs.stat(jsonTarget)).size;
                }
                results[idx] = {
                  input,
                  video_id: videoId,
                  canonical_stem: safeKnownStem,
                  status: 'skipped',
                  files: existingFiles,
                  bytes: totalBytes,
                };
                return;
              }
            }

            // Just-in-time signing right before streaming so 60s R2 signed URLs never expire
            const dl = await client.requestDownload(videoId, format);
            const safeStem = sanitizeOutputStem(dl.canonical_stem);
            const writtenFiles: string[] = [];
            let totalBytes = 0;

            if (needMp4) {
              if (!dl.mp4_url) {
                throw new BerryAeApiError('API response did not include mp4_url.', {
                  errorCode: 'MISSING_MP4_URL',
                });
              }
              const mp4Path = resolveSafeOutputPath(outDirAbs, `${safeStem}.mp4`);
              if (skip_existing && !overwrite && (await fileExists(mp4Path))) {
                totalBytes += (await fs.stat(mp4Path)).size;
              } else {
                totalBytes += await atomicStreamToFile(dl.mp4_url, mp4Path);
              }
              writtenFiles.push(mp4Path);
            }

            if (needJson) {
              const jsonPath = resolveSafeOutputPath(outDirAbs, `${safeStem}.json`);
              if (skip_existing && !overwrite && (await fileExists(jsonPath))) {
                totalBytes += (await fs.stat(jsonPath)).size;
              } else {
                let sidecarPayload: SidecarMetadataV1 | undefined = dl.sidecar_metadata;
                if (!sidecarPayload && dl.json_url) {
                  const sidecarRes = await fetch(dl.json_url, {
                    headers: { 'User-Agent': MCP_USER_AGENT },
                    signal: AbortSignal.timeout(30_000),
                  });
                  if (sidecarRes.ok) {
                    sidecarPayload = (await sidecarRes.json()) as SidecarMetadataV1;
                  }
                }
                if (!sidecarPayload) {
                  const detail = knownEntry?.sidecar
                    ? { sidecar_metadata: knownEntry.sidecar }
                    : await client.getVideoById(videoId);
                  sidecarPayload = detail.sidecar_metadata;
                }
                totalBytes += await atomicWriteJson(jsonPath, sidecarPayload);
              }
              writtenFiles.push(jsonPath);
            }

            results[idx] = {
              input,
              video_id: dl.video_id,
              canonical_stem: safeStem,
              status: 'downloaded',
              files: writtenFiles,
              bytes: totalBytes,
              reused_lease: dl.reused_lease,
              remaining_credits: dl.remaining_credits,
            };
          } catch (err) {
            const apiErr =
              err instanceof BerryAeApiError
                ? err
                : new BerryAeApiError(err instanceof Error ? err.message : 'Download failed.', {
                    errorCode: 'DOWNLOAD_FAILED',
                  });
            results[idx] = {
              input,
              video_id: UUID_REGEX.test(input) ? input : null,
              canonical_stem: null,
              status: 'error',
              files: [],
              bytes: 0,
              error_code: apiErr.errorCode,
              message: apiErr.message,
            };
          }
        };

        const workerCount = Math.min(MAX_DOWNLOAD_CONCURRENCY, uniqueIds.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (true) {
              const idx = nextIdx++;
              if (idx >= uniqueIds.length) break;
              await processOne(idx);
            }
          })
        );

        const downloaded = results.filter((r) => r.status === 'downloaded').length;
        const skipped = results.filter((r) => r.status === 'skipped').length;
        const failed = results.filter((r) => r.status === 'error').length;

        let latestRemainingCredits: number | undefined;
        for (const r of results) {
          if (typeof r.remaining_credits === 'number') {
            latestRemainingCredits = r.remaining_credits;
          }
        }

        const payload = {
          ok: failed === 0,
          dry_run: false,
          format,
          output_dir: outDirAbs,
          summary: {
            total: results.length,
            downloaded,
            skipped,
            failed,
          },
          ...(typeof latestRemainingCredits === 'number'
            ? { remaining_credits: latestRemainingCredits }
            : {}),
          results,
        };

        if (downloaded === 0 && skipped === 0 && failed > 0) {
          return {
            isError: true,
            content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
          };
        }

        return toolSuccess(payload);
      } catch (err) {
        return toolError(err);
      }
    }
  );
}
