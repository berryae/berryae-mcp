import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_BASE_URL } from './version.js';

export type ApiKeySource = 'env' | 'config' | 'none';

export interface StoredCliConfig {
  api_key?: string;
}

export interface RuntimeConfig {
  apiKey: string | null;
  apiKeySource: ApiKeySource;
  baseUrl: string;
  defaultOutDir: string;
}

export class ConfigError extends Error {
  readonly errorCode: string;

  constructor(message: string, errorCode = 'INVALID_CONFIG') {
    super(message);
    this.name = 'ConfigError';
    this.errorCode = errorCode;
  }
}

export function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const envHome = env.HOME?.trim();
  return envHome || os.homedir();
}

export function getCliConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveHomeDir(env), '.berryae', 'config.json');
}

export function normalizeAndValidateBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new ConfigError('BERRYAE_BASE_URL cannot be empty.', 'INVALID_BASE_URL');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ConfigError(`Invalid BERRYAE_BASE_URL: ${trimmed}`, 'INVALID_BASE_URL');
  }

  const host = parsed.hostname.toLowerCase();
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    throw new ConfigError(
      'Refusing insecure non-HTTPS BERRYAE_BASE_URL (http:// is allowed only for localhost or 127.0.0.1).',
      'INSECURE_BASE_URL'
    );
  }

  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

async function readStoredCliConfig(): Promise<StoredCliConfig> {
  try {
    const raw = await fs.readFile(getCliConfigPath(), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const obj = parsed as Record<string, unknown>;
    return {
      api_key:
        typeof obj.api_key === 'string' && obj.api_key.trim()
          ? obj.api_key.trim()
          : undefined,
    };
  } catch {
    return {};
  }
}

export async function resolveApiKey(): Promise<{
  apiKey: string | null;
  source: ApiKeySource;
}> {
  const envKey = process.env.BERRYAE_API_KEY?.trim();
  if (envKey) {
    return { apiKey: envKey, source: 'env' };
  }

  const stored = await readStoredCliConfig();
  if (stored.api_key) {
    return { apiKey: stored.api_key, source: 'config' };
  }

  return { apiKey: null, source: 'none' };
}

export function resolveBaseUrl(): string {
  const envBase = process.env.BERRYAE_BASE_URL?.trim();
  if (envBase) {
    return normalizeAndValidateBaseUrl(envBase);
  }
  return DEFAULT_BASE_URL;
}

export function resolveDefaultOutDir(): string {
  const envDir = process.env.BERRYAE_OUT_DIR?.trim();
  if (envDir) {
    if (envDir.includes('\0')) {
      throw new ConfigError('BERRYAE_OUT_DIR contains an invalid null byte.', 'INVALID_OUT_DIR');
    }
    return path.resolve(envDir);
  }
  return process.cwd();
}

export async function resolveRuntimeConfig(): Promise<RuntimeConfig> {
  const [{ apiKey, source }, baseUrl, defaultOutDir] = await Promise.all([
    resolveApiKey(),
    Promise.resolve(resolveBaseUrl()),
    Promise.resolve(resolveDefaultOutDir()),
  ]);
  return {
    apiKey,
    apiKeySource: source,
    baseUrl,
    defaultOutDir,
  };
}
