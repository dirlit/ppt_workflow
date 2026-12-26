/**
 * Zero-dependency BYOK AI block-editing client over native `fetch`.
 * Supports OpenAI, Gemini, and Anthropic protocols with explicit `fetchImpl` DI,
 * strict `DeckPatchOp[]` validation, structured error codes, and zero key persistence.
 */

import type { BlockIR, DeckPatchOp, SlideIR } from '../types/ir.ts';
import type {
  AiInstructInput,
  AiInstructResult,
  ByokConfig,
  ByokError,
  ByokProvider,
  FetchLike,
} from '../types/workflow.ts';
import { flattenSlideBlocks } from './ir-schema.ts';

export interface ByokClientOptions {
  readonly fetchImpl?: FetchLike;
}

const VALID_PROVIDERS: ReadonlySet<string> = new Set<ByokProvider>(['openai', 'gemini', 'anthropic']);
const VALID_OPS: ReadonlySet<string> = new Set([
  'slide_add', 'slide_delete', 'slide_patch', 'block_add', 'block_patch', 'block_lock', 'morph_link',
]);
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_BASE_URLS: Readonly<Record<ByokProvider, string>> = {
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  anthropic: 'https://api.anthropic.com/v1',
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function redactKey(text: string, apiKey: string): string {
  return apiKey.length >= 4 ? text.split(apiKey).join('[REDACTED]') : text;
}

function fail(config: Partial<ByokConfig>, error: ByokError, rawText?: string): AiInstructResult {
  const provider: ByokProvider =
    typeof config.provider === 'string' && VALID_PROVIDERS.has(config.provider)
      ? (config.provider as ByokProvider)
      : 'openai';
  return {
    ok: false,
    provider,
    model: typeof config.model === 'string' ? config.model : '',
    summary: error.message,
    ops: [],
    ...(rawText !== undefined ? { rawText } : {}),
    error,
  };
}

function validateConfig(config: unknown): ByokError | null {
  if (!isRecord(config)) return { code: 'INVALID_CONFIG', message: 'BYOK config must be an object' };
  if (typeof config.provider !== 'string' || !VALID_PROVIDERS.has(config.provider)) {
    return { code: 'INVALID_CONFIG', message: 'BYOK provider must be openai, gemini, or anthropic' };
  }
  const provider = config.provider as ByokProvider;
  if (!isNonEmptyStr(config.apiKey)) return { code: 'INVALID_CONFIG', provider, message: 'BYOK apiKey must be non-empty' };
  if (!isNonEmptyStr(config.model)) return { code: 'INVALID_CONFIG', provider, message: 'BYOK model must be non-empty' };
  if (config.timeoutMs !== undefined && (typeof config.timeoutMs !== 'number' || config.timeoutMs <= 0)) {
    return { code: 'INVALID_CONFIG', provider, message: 'BYOK timeoutMs must be a positive number' };
  }
  return null;
}

function buildPrompts(input: AiInstructInput, slide: SlideIR): { readonly system: string; readonly user: string } {
  const allBlocks = flattenSlideBlocks(slide);
  const selectedSet = new Set(input.selectedBlockIds ?? []);
  const focusedBlocks: readonly BlockIR[] =
    selectedSet.size > 0 ? allBlocks.filter((b) => selectedSet.has(b.blockId)) : allBlocks;
  const surroundingLayout = allBlocks.map((b) => ({
    blockId: b.blockId, kind: b.kind, bbox: b.bbox, locked: b.locked, selected: selectedSet.has(b.blockId),
  }));

  const system = [
    'You are a precision presentation slide IR patch assistant.',
    'Return ONLY a valid JSON object matching: {"summary":"<short summary>","ops":[<DeckPatchOp>, ...]}.',
    'Allowed ops: "block_patch", "block_add", "block_lock", "morph_link", "slide_patch", "slide_add", "slide_delete".',
    'Never modify or collide with locked=true blocks unless explicitly requested.',
  ].join('\n');

  const payload = {
    deckId: input.deck.deckId,
    canvas: input.deck.canvas,
    slideId: slide.slideId,
    slideTitle: slide.title ?? null,
    speakerNotes: slide.speakerNotes ?? null,
    instruction: input.instruction,
    selectedBlockIds: [...selectedSet],
    focusedBlocks,
    surroundingLayout,
    ...(input.styleProfile !== undefined
      ? { styleHints: { preset: input.styleProfile.preset, density: input.styleProfile.density, palette: input.styleProfile.palette, typography: input.styleProfile.typography } }
      : {}),
  };
  return { system, user: JSON.stringify(payload, null, 2) };
}

function buildProviderRequest(
  config: ByokConfig,
  prompts: { readonly system: string; readonly user: string },
): { readonly url: string; readonly headers: Record<string, string>; readonly body: string } {
  const baseUrl = (config.baseUrl?.trim() || DEFAULT_BASE_URLS[config.provider]).replace(/\/+$/, '');
  const temperature = config.temperature ?? 0.2;

  if (config.provider === 'openai') {
    return {
      url: `${baseUrl}/chat/completions`,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({
        model: config.model,
        temperature,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: prompts.system },
          { role: 'user', content: prompts.user },
        ],
      }),
    };
  }

  if (config.provider === 'gemini') {
    return {
      url: `${baseUrl}/models/${encodeURIComponent(config.model)}:generateContent`,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': config.apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: prompts.system }] },
        contents: [{ role: 'user', parts: [{ text: prompts.user }] }],
        generationConfig: { temperature, responseMimeType: 'application/json' },
      }),
    };
  }

  return {
    url: `${baseUrl}/messages`,
    headers: { 'content-type': 'application/json', 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: config.model,
      max_tokens: 2048,
      temperature,
      system: prompts.system,
      messages: [{ role: 'user', content: prompts.user }],
    }),
  };
}

function extractModelText(provider: ByokProvider, payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  if (provider === 'openai') {
    const choices = payload['choices'];
    const msg = Array.isArray(choices) && isRecord(choices[0]) ? choices[0]['message'] : null;
    return isRecord(msg) && typeof msg['content'] === 'string' ? msg['content'] : null;
  }
  if (provider === 'gemini') {
    const candidates = payload['candidates'];
    const content = Array.isArray(candidates) && isRecord(candidates[0]) ? candidates[0]['content'] : null;
    if (!isRecord(content) || !Array.isArray(content['parts'])) return null;
    const texts = content['parts']
      .filter((p): p is Record<string, unknown> => isRecord(p) && typeof p['text'] === 'string')
      .map((p) => p['text'] as string);
    return texts.length > 0 ? texts.join('') : null;
  }
  const content = payload['content'];
  if (!Array.isArray(content)) return null;
  const texts = content
    .filter((b): b is Record<string, unknown> => isRecord(b) && b['type'] === 'text' && typeof b['text'] === 'string')
    .map((b) => b['text'] as string);
  return texts.length > 0 ? texts.join('') : null;
}

function stripJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fenced) return fenced[1].trim();
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  return first >= 0 && last > first ? trimmed.slice(first, last + 1) : trimmed;
}

function validateOpShape(raw: unknown, idx: number, errors: string[]): raw is DeckPatchOp {
  if (!isRecord(raw) || typeof raw['op'] !== 'string' || !VALID_OPS.has(raw['op'])) {
    errors.push(`ops[${idx}]: invalid or unsupported op`);
    return false;
  }
  const op = raw['op'];
  const before = errors.length;
  if (op === 'slide_add') {
    if (!isRecord(raw['slide'])) errors.push(`ops[${idx}]: slide_add requires slide object`);
    return errors.length === before;
  }
  if (!isNonEmptyStr(raw['slideId'])) errors.push(`ops[${idx}]: ${op} requires non-empty slideId`);
  if (op === 'slide_patch' && !isRecord(raw['patch'])) errors.push(`ops[${idx}]: slide_patch requires patch object`);
  if (op === 'block_add' && !isRecord(raw['block'])) errors.push(`ops[${idx}]: block_add requires block object`);
  if (op === 'block_patch') {
    if (!isNonEmptyStr(raw['blockId'])) errors.push(`ops[${idx}]: block_patch requires blockId`);
    if (!isRecord(raw['patch'])) errors.push(`ops[${idx}]: block_patch requires patch object`);
  }
  if (op === 'block_lock') {
    if (!isNonEmptyStr(raw['blockId'])) errors.push(`ops[${idx}]: block_lock requires blockId`);
    if (typeof raw['locked'] !== 'boolean') errors.push(`ops[${idx}]: block_lock requires boolean locked`);
  }
  if (op === 'morph_link') {
    if (!isNonEmptyStr(raw['blockId'])) errors.push(`ops[${idx}]: morph_link requires blockId`);
    if (raw['morphId'] !== null && !isNonEmptyStr(raw['morphId'])) {
      errors.push(`ops[${idx}]: morph_link requires string or null morphId`);
    }
  }
  return errors.length === before;
}

/** Calls the configured BYOK provider via injected/global `fetch` and validates returned patch ops. */
export async function requestByokBlockPatch(
  input: AiInstructInput,
  options: ByokClientOptions = {},
): Promise<AiInstructResult> {
  const cfgError = validateConfig(input.config);
  if (cfgError) return fail(input.config ?? {}, cfgError);
  const { config } = input;

  if (!isNonEmptyStr(input.instruction)) {
    return fail(config, { code: 'INVALID_CONFIG', provider: config.provider, message: 'AI instruction must be non-empty' });
  }
  const slide = input.deck.slides.find((s) => s.slideId === input.slideId);
  if (!slide) {
    return fail(config, { code: 'INVALID_CONFIG', provider: config.provider, message: `Slide "${input.slideId}" not found` });
  }

  const fetchFn: FetchLike = options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const reqSpec = buildProviderRequest(config, buildPrompts(input, slide));
  const controller = new AbortController();
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetchFn(reqSpec.url, {
      method: 'POST',
      headers: reqSpec.headers,
      body: reqSpec.body,
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const rawMsg = err instanceof Error ? err.message : String(err);
    return fail(config, {
      code: isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
      provider: config.provider,
      message: redactKey(isAbort ? `Provider timed out after ${timeoutMs}ms` : rawMsg, config.apiKey),
    });
  }
  clearTimeout(timer);

  const responseText = await response.text().catch(() => '');
  if (!response.ok) {
    return fail(config, {
      code: 'HTTP_ERROR',
      provider: config.provider,
      status: response.status,
      message: redactKey(`Provider HTTP ${response.status}: ${responseText.slice(0, 240) || response.statusText}`, config.apiKey),
    });
  }

  let apiJson: unknown;
  try {
    apiJson = JSON.parse(responseText) as unknown;
  } catch {
    return fail(config, { code: 'INVALID_RESPONSE', provider: config.provider, message: 'Provider response is not valid JSON' });
  }

  const modelText = extractModelText(config.provider, apiJson);
  if (!modelText) {
    return fail(config, { code: 'INVALID_RESPONSE', provider: config.provider, message: `No text in ${config.provider} response` });
  }

  const safeRaw = redactKey(modelText, config.apiKey);
  let parsedPatch: unknown;
  try {
    parsedPatch = JSON.parse(stripJsonFence(safeRaw)) as unknown;
  } catch {
    return fail(config, { code: 'PATCH_PARSE_ERROR', provider: config.provider, message: 'Model output is not valid patch JSON' }, safeRaw);
  }

  const rawOps = Array.isArray(parsedPatch)
    ? parsedPatch
    : isRecord(parsedPatch) && Array.isArray(parsedPatch['ops'])
      ? parsedPatch['ops']
      : null;
  if (!rawOps) {
    return fail(config, { code: 'PATCH_VALIDATION_ERROR', provider: config.provider, message: 'Patch payload requires an "ops" array' }, safeRaw);
  }

  const opErrors: string[] = [];
  const validOps: DeckPatchOp[] = [];
  for (let i = 0; i < rawOps.length; i += 1) {
    if (validateOpShape(rawOps[i], i, opErrors)) validOps.push(rawOps[i] as DeckPatchOp);
  }
  if (opErrors.length > 0) {
    return fail(
      config,
      { code: 'PATCH_VALIDATION_ERROR', provider: config.provider, message: `Invalid patch operations (${opErrors.length})`, details: opErrors },
      safeRaw,
    );
  }

  const summary = redactKey(
    isRecord(parsedPatch) && isNonEmptyStr(parsedPatch['summary'])
      ? parsedPatch['summary'].trim()
      : `AI 生成 ${validOps.length} 条补丁`,
    config.apiKey,
  );

  return { ok: true, provider: config.provider, model: config.model, summary, ops: validOps, rawText: safeRaw };
}
