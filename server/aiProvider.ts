import { GoogleGenAI } from '@google/genai';
import type { DatabaseSync } from 'node:sqlite';
import { sanitizeSecretFromText } from './credentials.ts';

export type AiProviderType = 'ollama' | 'openai_compatible' | 'gemini';

export const DEFAULT_OLLAMA_CHAT_MODEL = 'phi4-mini:latest';
export const DEFAULT_OLLAMA_EMBEDDING_MODEL = 'bge-m3:latest';

export interface OllamaModelInfo {
  name: string;
  size?: number;
  modified_at?: string;
}

export interface AiCompletionRequest {
  db: DatabaseSync;
  providerOverride?: AiProviderType | 'custom_openai';
  customEndpointOverride?: string;
  customModelOverride?: string;
  systemInstruction: string;
  userPrompt: string;
  signal?: AbortSignal;
}

export interface AiCompletionResult {
  text: string;
  modelLabel: string;
  provider: AiProviderType;
}

function readSettingsMap(db: DatabaseSync): Record<string, string> {
  const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>;
  const out: Record<string, string> = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}

export function normalizeHttpUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('Endpoint URL is required.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid endpoint URL: "${trimmed}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// endpoint URLs are allowed.');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function normalizeProvider(raw?: string): AiProviderType {
  if (raw === 'ollama') return 'ollama';
  if (raw === 'openai_compatible' || raw === 'custom_openai') return 'openai_compatible';
  return 'gemini';
}

export async function listOllamaModels(baseUrl?: string): Promise<{
  baseUrl: string;
  models: OllamaModelInfo[];
}> {
  const cleanBase = normalizeHttpUrl(baseUrl || 'http://localhost:11434').replace(/\/v1$/i, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(`${cleanBase}/api/tags`, {
      method: 'GET',
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`Ollama returned HTTP ${resp.status} at ${cleanBase}/api/tags.`);
    }
    const data = (await resp.json()) as {
      models?: Array<{ name?: string; model?: string; size?: number; modified_at?: string }>;
    };
    const models: OllamaModelInfo[] = (data.models || [])
      .map((m) => ({
        name: String(m.name || m.model || '').trim(),
        size: typeof m.size === 'number' ? m.size : undefined,
        modified_at: typeof m.modified_at === 'string' ? m.modified_at : undefined,
      }))
      .filter((m) => Boolean(m.name));
    return { baseUrl: cleanBase, models };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`Timed out connecting to Ollama at ${cleanBase}. Make sure Ollama is running.`);
    }
    throw new Error(
      err instanceof Error
        ? err.message
        : `Failed to reach Ollama at ${cleanBase}. Make sure Ollama is running.`
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function testAiProviderConnection(params: {
  db: DatabaseSync;
  provider: AiProviderType | 'custom_openai';
  url?: string;
  model?: string;
  apiKey?: string;
}): Promise<{ ok: boolean; provider: AiProviderType; message: string; models?: OllamaModelInfo[] }> {
  const provider = normalizeProvider(params.provider);
  const settings = readSettingsMap(params.db);

  if (provider === 'ollama') {
    const targetUrl = params.url || settings.ai_ollama_url || 'http://localhost:11434';
    const { baseUrl, models } = await listOllamaModels(targetUrl);
    return {
      ok: true,
      provider,
      models,
      message:
        models.length > 0
          ? `Connected to Ollama at ${baseUrl}. Found ${models.length} local model(s).`
          : `Connected to Ollama at ${baseUrl}, but no local models are pulled yet.`,
    };
  }

  if (provider === 'openai_compatible') {
    const rawEndpoint =
      params.url || settings.ai_openai_url || settings.custom_llm_endpoint || '';
    const cleanEndpoint = normalizeHttpUrl(rawEndpoint);
    const modelsUrl = cleanEndpoint.endsWith('/chat/completions')
      ? cleanEndpoint.replace(/\/chat\/completions$/i, '/models')
      : cleanEndpoint.endsWith('/v1')
      ? `${cleanEndpoint}/models`
      : `${cleanEndpoint}/v1/models`;

    const headers: Record<string, string> = {};
    const apiKey = String(params.apiKey ?? settings.ai_openai_api_key ?? '').trim();
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const resp = await fetch(modelsUrl, { method: 'GET', headers, signal: controller.signal });
      if (!resp.ok) {
        throw new Error(`Endpoint returned HTTP ${resp.status} at ${modelsUrl}.`);
      }
      return {
        ok: true,
        provider,
        message: `Connected to OpenAI-compatible endpoint (${cleanEndpoint}).`,
      };
    } catch (err) {
      const rawMsg =
        err instanceof Error
          ? `OpenAI-compatible connection failed: ${err.message}`
          : 'Failed to connect to OpenAI-compatible endpoint.';
      throw new Error(sanitizeSecretFromText(rawMsg, apiKey ? [apiKey] : []));
    } finally {
      clearTimeout(timer);
    }
  }

  const geminiKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (!geminiKey) {
    throw new Error('GEMINI_API_KEY is not configured in the server environment.');
  }
  const model =
    (params.model || settings.ai_gemini_chat_model || 'gemini-4-hydrogen').trim() ||
    'gemini-4-hydrogen';
  return {
    ok: true,
    provider: 'gemini',
    message: `Google Gemini server API key is configured (selected model: ${model}).`,
  };
}

export async function generateOllamaEmbedding(params: {
  db: DatabaseSync;
  input: string | string[];
  customEndpointOverride?: string;
  customModelOverride?: string;
  signal?: AbortSignal;
}): Promise<{
  embeddings: number[][];
  model: string;
  modelLabel: string;
  dimensions: number;
}> {
  const settings = readSettingsMap(params.db);
  const baseUrl = (
    params.customEndpointOverride ||
    settings.ai_ollama_url ||
    'http://localhost:11434'
  ).trim();
  // Never substitute the chat model for the embedding model
  const model = (
    params.customModelOverride ||
    settings.ai_ollama_embedding_model ||
    DEFAULT_OLLAMA_EMBEDDING_MODEL
  ).trim();

  if (!model) {
    throw new Error(
      'No Ollama embedding model is selected. Open Settings -> AI Connections and select an embedding model.'
    );
  }
  if (params.signal?.aborted) {
    const abortErr = new Error('Operation cancelled by user.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const cleanBase = normalizeHttpUrl(baseUrl || 'http://localhost:11434').replace(/\/v1$/i, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  const fetchSignal = params.signal
    ? AbortSignal.any([controller.signal, params.signal])
    : controller.signal;

  try {
    const resp = await fetch(`${cleanBase}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        input: params.input,
      }),
      signal: fetchSignal,
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      if (resp.status === 404 || /not found/i.test(errText)) {
        throw new Error(
          `Ollama embedding model "${model}" is not installed on ${cleanBase}. Install it manually with "ollama pull ${model}" (automatic downloads are disabled).`
        );
      }
      throw new Error(
        `Ollama /api/embed error (HTTP ${resp.status}): ${errText.slice(0, 240) || 'Request failed'}`
      );
    }

    const data = (await resp.json()) as {
      embeddings?: number[][];
      embedding?: number[];
    };

    const embeddings: number[][] = Array.isArray(data.embeddings)
      ? data.embeddings.filter((vec) => Array.isArray(vec) && vec.length > 0)
      : Array.isArray(data.embedding) && data.embedding.length > 0
      ? [data.embedding]
      : [];

    if (embeddings.length === 0) {
      throw new Error(`Ollama /api/embed returned empty embeddings for model "${model}".`);
    }

    return {
      embeddings,
      model,
      modelLabel: `Ollama Embed: ${model}`,
      dimensions: embeddings[0].length,
    };
  } catch (err) {
    if (params.signal?.aborted) {
      const abortErr = new Error('Operation cancelled by user.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`Ollama /api/embed request timed out (${cleanBase}).`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function testOllamaChatModelConnection(params: {
  db: DatabaseSync;
  url?: string;
  model?: string;
}): Promise<{ ok: boolean; model: string; endpoint: string; message: string }> {
  const settings = readSettingsMap(params.db);
  const rawUrl = (params.url || settings.ai_ollama_url || 'http://localhost:11434').trim();
  const cleanBase = normalizeHttpUrl(rawUrl).replace(/\/v1$/i, '');
  const model = (
    params.model ||
    settings.ai_ollama_chat_model ||
    DEFAULT_OLLAMA_CHAT_MODEL
  ).trim();
  if (!model) {
    throw new Error('Select or enter an Ollama Chat Model name before testing.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const resp = await fetch(`${cleanBase}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        options: { num_predict: 8 },
      }),
      signal: controller.signal,
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      if (resp.status === 404 || /not found/i.test(errText)) {
        throw new Error(
          `Chat model "${model}" is not installed on ${cleanBase}. Install it manually with "ollama pull ${model}" (automatic downloads are disabled).`
        );
      }
      throw new Error(
        `Ollama /api/chat failed (HTTP ${resp.status}): ${errText.slice(0, 200) || 'Request failed'}`
      );
    }
    const data = (await resp.json()) as {
      message?: { content?: string };
      response?: string;
    };
    const reply = String(data.message?.content || data.response || '').trim();
    if (!reply) {
      throw new Error(`Ollama /api/chat returned an empty response for model "${model}".`);
    }
    return {
      ok: true,
      model,
      endpoint: `${cleanBase}/api/chat`,
      message: `Chat model "${model}" responded via /api/chat.`,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`Timed out testing Ollama chat model "${model}" at ${cleanBase}/api/chat.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function testOllamaEmbeddingModelConnection(params: {
  db: DatabaseSync;
  url?: string;
  model?: string;
}): Promise<{
  ok: boolean;
  model: string;
  endpoint: string;
  dimensions: number;
  message: string;
}> {
  const settings = readSettingsMap(params.db);
  const rawUrl = (params.url || settings.ai_ollama_url || 'http://localhost:11434').trim();
  const cleanBase = normalizeHttpUrl(rawUrl).replace(/\/v1$/i, '');
  // Strictly use embedding model setting/input — never fall back to chat model
  const model = (
    params.model ??
    settings.ai_ollama_embedding_model ??
    DEFAULT_OLLAMA_EMBEDDING_MODEL
  ).trim();
  if (!model) {
    throw new Error('Select or enter an Ollama Embedding Model name before testing.');
  }

  const res = await generateOllamaEmbedding({
    db: params.db,
    input: 'My GPT Archive embedding connection test',
    customEndpointOverride: cleanBase,
    customModelOverride: model,
  });

  return {
    ok: true,
    model: res.model,
    endpoint: `${cleanBase}/api/embed`,
    dimensions: res.dimensions,
    message: `Embedding model "${res.model}" responded via /api/embed (${res.dimensions} dimensions).`,
  };
}

async function callOllamaCompletion(params: {
  baseUrl: string;
  model: string;
  systemInstruction: string;
  userPrompt: string;
  signal?: AbortSignal;
}): Promise<AiCompletionResult> {
  if (!params.model) {
    throw new Error(
      'No Ollama chat model is selected. Open Settings -> Optional AI Engine and select an Ollama model first.'
    );
  }
  if (params.signal?.aborted) {
    const abortErr = new Error('Operation cancelled by user.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  const cleanBase = normalizeHttpUrl(params.baseUrl || 'http://localhost:11434').replace(/\/v1$/i, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  const fetchSignal = params.signal
    ? AbortSignal.any([controller.signal, params.signal])
    : controller.signal;
  try {
    const resp = await fetch(`${cleanBase}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: params.model,
        stream: false,
        messages: [
          { role: 'system', content: params.systemInstruction },
          { role: 'user', content: params.userPrompt },
        ],
      }),
      signal: fetchSignal,
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      if (resp.status === 404 || /not found/i.test(errText)) {
        throw new Error(
          `Ollama chat model "${params.model}" is not installed on ${cleanBase}. Install it manually with "ollama pull ${params.model}" (automatic downloads are disabled).`
        );
      }
      throw new Error(
        `Ollama error (HTTP ${resp.status}): ${errText.slice(0, 240) || 'Request failed'}`
      );
    }
    const data = (await resp.json()) as {
      message?: { content?: string };
      response?: string;
    };
    const text = String(data.message?.content || data.response || '').trim();
    if (!text) {
      throw new Error('Ollama returned an empty response.');
    }
    return {
      text,
      modelLabel: `Ollama: ${params.model}`,
      provider: 'ollama',
    };
  } catch (err) {
    if (params.signal?.aborted) {
      const abortErr = new Error('Operation cancelled by user.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`Ollama request timed out (${cleanBase}).`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function callOpenAiCompatibleCompletion(params: {
  endpoint: string;
  model: string;
  apiKey?: string;
  systemInstruction: string;
  userPrompt: string;
  signal?: AbortSignal;
}): Promise<AiCompletionResult> {
  if (!params.endpoint) {
    throw new Error(
      'No OpenAI-compatible endpoint URL is configured. Set it in Settings -> Optional AI Engine.'
    );
  }
  if (!params.model) {
    throw new Error(
      'No OpenAI-compatible chat model is configured. Set it in Settings -> Optional AI Engine.'
    );
  }

  const clean = normalizeHttpUrl(params.endpoint);
  const chatUrl = clean.endsWith('/chat/completions')
    ? clean
    : clean.endsWith('/v1')
    ? `${clean}/chat/completions`
    : `${clean}/v1/chat/completions`;

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (params.apiKey?.trim()) {
    headers.Authorization = `Bearer ${params.apiKey.trim()}`;
  }

  if (params.signal?.aborted) {
    const abortErr = new Error('Operation cancelled by user.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  const fetchSignal = params.signal
    ? AbortSignal.any([controller.signal, params.signal])
    : controller.signal;
  try {
    const resp = await fetch(chatUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: params.model,
        messages: [
          { role: 'system', content: params.systemInstruction },
          { role: 'user', content: params.userPrompt },
        ],
      }),
      signal: fetchSignal,
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(
        `OpenAI-compatible endpoint error (HTTP ${resp.status}): ${errText.slice(0, 240) || 'Request failed'}`
      );
    }
    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = String(data.choices?.[0]?.message?.content || '').trim();
    if (!text) {
      throw new Error('OpenAI-compatible endpoint returned an empty response.');
    }
    return {
      text,
      modelLabel: `OpenAI-Compatible: ${params.model}`,
      provider: 'openai_compatible',
    };
  } catch (err) {
    if (params.signal?.aborted) {
      const abortErr = new Error('Operation cancelled by user.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (err instanceof Error) {
      throw new Error(sanitizeSecretFromText(err.message, params.apiKey ? [params.apiKey] : []));
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function callGeminiCompletion(params: {
  model: string;
  systemInstruction: string;
  userPrompt: string;
  signal?: AbortSignal;
}): Promise<AiCompletionResult> {
  if (params.signal?.aborted) {
    const abortErr = new Error('Operation cancelled by user.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured on the server. Add it via Settings > Secrets or choose Ollama / Local Offline Analyzer.'
    );
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const model = params.model || 'gemini-4-hydrogen';
  const responsePromise = ai.models.generateContent({
    model,
    contents: params.userPrompt,
    config: {
      systemInstruction: params.systemInstruction,
      ...(params.signal ? { abortSignal: params.signal } : {}),
    },
  });

  let response: Awaited<typeof responsePromise>;
  if (params.signal) {
    response = await Promise.race([
      responsePromise,
      new Promise<never>((_resolve, reject) => {
        if (params.signal?.aborted) {
          const abortErr = new Error('Operation cancelled by user.');
          abortErr.name = 'AbortError';
          reject(abortErr);
          return;
        }
        params.signal?.addEventListener(
          'abort',
          () => {
            const abortErr = new Error('Operation cancelled by user.');
            abortErr.name = 'AbortError';
            reject(abortErr);
          },
          { once: true }
        );
      }),
    ]);
  } else {
    response = await responsePromise;
  }

  const text = String(response.text || '').trim();
  if (!text) {
    throw new Error('Google Gemini returned an empty response.');
  }

  return {
    text,
    modelLabel: `Gemini: ${model}`,
    provider: 'gemini',
  };
}

export async function generateChatCompletion(
  req: AiCompletionRequest
): Promise<AiCompletionResult> {
  if (req.signal?.aborted) {
    const abortErr = new Error('Operation cancelled by user.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  const settings = readSettingsMap(req.db);
  const provider = normalizeProvider(req.providerOverride || settings.ai_provider);

  if (provider === 'ollama') {
    const baseUrl =
      (req.customEndpointOverride || settings.ai_ollama_url || 'http://localhost:11434').trim();
    const model =
      (
        req.customModelOverride ||
        settings.ai_ollama_chat_model ||
        DEFAULT_OLLAMA_CHAT_MODEL
      ).trim() || DEFAULT_OLLAMA_CHAT_MODEL;
    return callOllamaCompletion({
      baseUrl,
      model,
      systemInstruction: req.systemInstruction,
      userPrompt: req.userPrompt,
      signal: req.signal,
    });
  }

  if (provider === 'openai_compatible') {
    const endpoint =
      (
        req.customEndpointOverride ||
        settings.ai_openai_url ||
        settings.custom_llm_endpoint ||
        ''
      ).trim();
    const model =
      (
        req.customModelOverride ||
        settings.ai_openai_chat_model ||
        settings.custom_llm_model ||
        ''
      ).trim();
    const apiKey = (settings.ai_openai_api_key || '').trim() || undefined;
    return callOpenAiCompatibleCompletion({
      endpoint,
      model,
      apiKey,
      systemInstruction: req.systemInstruction,
      userPrompt: req.userPrompt,
      signal: req.signal,
    });
  }

  const geminiModel =
    (req.customModelOverride || settings.ai_gemini_chat_model || 'gemini-4-hydrogen').trim() ||
    'gemini-4-hydrogen';
  return callGeminiCompletion({
    model: geminiModel,
    systemInstruction: req.systemInstruction,
    userPrompt: req.userPrompt,
    signal: req.signal,
  });
}
