import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  Eye,
  EyeOff,
  Loader2,
  RefreshCw,
  Save,
  Server,
  Sparkles,
} from 'lucide-react';
import { api } from '../lib/api';
import type { ArchiveStats } from '../types/archive';

interface AiConnectionSettingsProps {
  settings: Record<string, string>;
  stats: ArchiveStats | null;
  onSaveSettings: (patch: Record<string, string>) => Promise<void>;
}

const DEFAULT_OLLAMA_CHAT_MODEL = 'phi4-mini:latest';
const DEFAULT_OLLAMA_EMBEDDING_MODEL = 'bge-m3:latest';

const GEMINI_MODEL_OPTIONS = [
  { value: 'gemini-4-hydrogen', label: 'gemini-4-hydrogen (Fast / Summarization)' },
  { value: 'gemini-3.1-flash-lite', label: 'gemini-3.1-flash-lite (Lightweight)' },
  { value: 'gemini-4-neon', label: 'gemini-4-neon (Complex Reasoning)' },
  { value: 'gemini-4-carbon', label: 'gemini-4-carbon (Deep Analysis)' },
];

export const AiConnectionSettings: React.FC<AiConnectionSettingsProps> = ({
  settings,
  stats,
  onSaveSettings,
}) => {
  const [ollamaUrl, setOllamaUrl] = useState(
    settings.ai_ollama_url || 'http://localhost:11434'
  );
  const [ollamaChatModel, setOllamaChatModel] = useState(
    settings.ai_ollama_chat_model || DEFAULT_OLLAMA_CHAT_MODEL
  );
  const [ollamaEmbeddingModel, setOllamaEmbeddingModel] = useState(
    settings.ai_ollama_embedding_model || DEFAULT_OLLAMA_EMBEDDING_MODEL
  );
  const [ollamaModels, setOllamaModels] = useState<Array<{ name: string }>>([]);
  const [loadingOllama, setLoadingOllama] = useState(false);

  const [testingChat, setTestingChat] = useState(false);
  const [chatTestResult, setChatTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  const [testingEmbedding, setTestingEmbedding] = useState(false);
  const [embeddingTestResult, setEmbeddingTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  const [openaiUrl, setOpenaiUrl] = useState(
    settings.ai_openai_url || settings.custom_llm_endpoint || ''
  );
  const [openaiModel, setOpenaiModel] = useState(
    settings.ai_openai_chat_model || settings.custom_llm_model || ''
  );
  const [openaiApiKey, setOpenaiApiKey] = useState('');
  const [showOpenaiApiKey, setShowOpenaiApiKey] = useState(false);
  const [clearSavedKey, setClearSavedKey] = useState(false);
  const [testingOpenai, setTestingOpenai] = useState(false);

  const [geminiModel, setGeminiModel] = useState(
    settings.ai_gemini_chat_model || 'gemini-4-hydrogen'
  );

  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const savedKeyConfigured = settings.ai_openai_api_key_configured === '1';

  useEffect(() => {
    setOllamaUrl(settings.ai_ollama_url || 'http://localhost:11434');
    setOllamaChatModel(settings.ai_ollama_chat_model || DEFAULT_OLLAMA_CHAT_MODEL);
    setOllamaEmbeddingModel(
      settings.ai_ollama_embedding_model || DEFAULT_OLLAMA_EMBEDDING_MODEL
    );
    setOpenaiUrl(settings.ai_openai_url || settings.custom_llm_endpoint || '');
    setOpenaiModel(settings.ai_openai_chat_model || settings.custom_llm_model || '');
    setOpenaiApiKey('');
    setClearSavedKey(false);
    setGeminiModel(settings.ai_gemini_chat_model || 'gemini-4-hydrogen');
  }, [settings]);

  const chatModelDropdownOptions = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const candidate of [
      ollamaChatModel.trim(),
      DEFAULT_OLLAMA_CHAT_MODEL,
      ...ollamaModels.map((m) => m.name),
    ]) {
      if (!candidate || seen.has(candidate)) continue;
      seen.add(candidate);
      list.push(candidate);
    }
    return list;
  }, [ollamaChatModel, ollamaModels]);

  const embeddingModelDropdownOptions = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const candidate of [
      ollamaEmbeddingModel.trim(),
      DEFAULT_OLLAMA_EMBEDDING_MODEL,
      ...ollamaModels.map((m) => m.name),
    ]) {
      if (!candidate || seen.has(candidate)) continue;
      seen.add(candidate);
      list.push(candidate);
    }
    return list;
  }, [ollamaEmbeddingModel, ollamaModels]);

  const handleFetchOllamaModels = async () => {
    setLoadingOllama(true);
    setStatusMsg(null);
    setErrorMsg(null);
    try {
      const res = await api.listOllamaModels(ollamaUrl.trim() || 'http://localhost:11434');
      setOllamaModels(res.models);
      setStatusMsg(
        res.models.length > 0
          ? `Connected to Ollama (${res.baseUrl}) and loaded ${res.models.length} installed local model(s).`
          : `Connected to Ollama (${res.baseUrl}), but no models are installed locally yet.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to connect to Ollama.');
    } finally {
      setLoadingOllama(false);
    }
  };

  const handleTestChatModel = async () => {
    const modelToTest = ollamaChatModel.trim();
    if (!modelToTest) {
      setChatTestResult({
        ok: false,
        message: 'Enter or select an Ollama Chat Model before testing.',
      });
      return;
    }
    setTestingChat(true);
    setChatTestResult(null);
    try {
      const res = await api.testOllamaChatModel({
        url: ollamaUrl.trim() || 'http://localhost:11434',
        model: modelToTest,
      });
      setChatTestResult({ ok: true, message: res.message });
    } catch (err) {
      setChatTestResult({
        ok: false,
        message: err instanceof Error ? err.message : 'Ollama chat model test failed.',
      });
    } finally {
      setTestingChat(false);
    }
  };

  const handleTestEmbeddingModel = async () => {
    const modelToTest = ollamaEmbeddingModel.trim();
    if (!modelToTest) {
      setEmbeddingTestResult({
        ok: false,
        message: 'Enter or select an Ollama Embedding Model before testing.',
      });
      return;
    }
    setTestingEmbedding(true);
    setEmbeddingTestResult(null);
    try {
      const res = await api.testOllamaEmbeddingModel({
        url: ollamaUrl.trim() || 'http://localhost:11434',
        model: modelToTest,
      });
      setEmbeddingTestResult({ ok: true, message: res.message });
    } catch (err) {
      setEmbeddingTestResult({
        ok: false,
        message: err instanceof Error ? err.message : 'Ollama embedding model test failed.',
      });
    } finally {
      setTestingEmbedding(false);
    }
  };

  const handleTestOpenai = async () => {
    setTestingOpenai(true);
    setStatusMsg(null);
    setErrorMsg(null);
    try {
      const res = await api.testAiConnection({
        provider: 'openai_compatible',
        url: openaiUrl.trim(),
        model: openaiModel.trim(),
        ...(openaiApiKey.trim() ? { apiKey: openaiApiKey.trim() } : {}),
      });
      setStatusMsg(res.message);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Endpoint connection test failed.');
    } finally {
      setTestingOpenai(false);
    }
  };

  const handleSaveAll = async () => {
    setSaving(true);
    setStatusMsg(null);
    setErrorMsg(null);
    try {
      const cleanOllamaUrl = ollamaUrl.trim() || 'http://localhost:11434';
      const cleanChatModel = ollamaChatModel.trim() || DEFAULT_OLLAMA_CHAT_MODEL;
      const cleanEmbeddingModel =
        ollamaEmbeddingModel.trim() || DEFAULT_OLLAMA_EMBEDDING_MODEL;
      const cleanOpenaiUrl = openaiUrl.trim();
      const cleanOpenaiModel = openaiModel.trim();
      const cleanOpenaiKey = openaiApiKey.trim();

      const patch: Record<string, string> = {
        ai_ollama_url: cleanOllamaUrl,
        ai_ollama_chat_model: cleanChatModel,
        ai_ollama_embedding_model: cleanEmbeddingModel,
        ai_openai_url: cleanOpenaiUrl,
        ai_openai_chat_model: cleanOpenaiModel,
        custom_llm_endpoint: cleanOpenaiUrl,
        custom_llm_model: cleanOpenaiModel,
        ai_gemini_chat_model: geminiModel.trim() || 'gemini-4-hydrogen',
      };

      if (cleanOpenaiKey) {
        patch.ai_openai_api_key = cleanOpenaiKey;
      } else if (clearSavedKey) {
        patch.clear_ai_openai_api_key = '1';
      }

      await onSaveSettings(patch);
      setOpenaiApiKey('');
      setClearSavedKey(false);
      setStatusMsg('AI provider and local Ollama chat/embedding settings saved to your profile.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save AI settings.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      {statusMsg && (
        <div className="flex items-start gap-2 p-3 rounded border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-200">
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{statusMsg}</span>
        </div>
      )}

      {errorMsg && (
        <div className="flex items-start gap-2 p-3 rounded border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Privacy Notice */}
      <div className="p-3.5 rounded-md border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/30 text-zinc-600 dark:text-zinc-300">
        All archive features, Title Match Sorting, and deterministic Knowledge Library extraction work 100% offline with no AI configuration. Conversations are only sent to a model when you explicitly choose one and run an AI feature. Missing Ollama models are never downloaded automatically.
      </div>

      {/* Ollama (Local) */}
      <div className="p-4 rounded-md border border-zinc-200 dark:border-zinc-800 space-y-4">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 font-semibold text-sm text-zinc-900 dark:text-zinc-100">
            <Cpu className="w-4 h-4 text-blue-600" />
            <span>Ollama (Local Computer)</span>
          </div>
          <button
            type="button"
            disabled={loadingOllama}
            onClick={handleFetchOllamaModels}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingOllama ? 'animate-spin' : ''}`} />
            <span>{loadingOllama ? 'Checking...' : 'Fetch Local Models'}</span>
          </button>
        </div>

        <div>
          <label className="block font-medium text-zinc-600 dark:text-zinc-400 mb-1">
            Ollama Server URL
          </label>
          <input
            value={ollamaUrl}
            onChange={(e) => setOllamaUrl(e.target.value)}
            placeholder="http://localhost:11434"
            className="w-full px-3 py-2 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-mono"
          />
        </div>

        {/* Independent Chat Model & Embedding Model Cards */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Chat Model (/api/chat) */}
          <div className="p-3 rounded-md border border-zinc-200 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-900/30 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="font-semibold text-xs text-zinc-900 dark:text-zinc-100">
                  Chat Model
                </div>
                <div className="text-[11px] text-zinc-500 dark:text-zinc-400 font-mono">
                  Endpoint: /api/chat · Default: {DEFAULT_OLLAMA_CHAT_MODEL}
                </div>
              </div>
              <button
                type="button"
                disabled={testingChat}
                onClick={handleTestChatModel}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-[11px] font-medium disabled:opacity-50 shrink-0"
              >
                {testingChat && <Loader2 className="w-3 h-3 animate-spin" />}
                <span>{testingChat ? 'Testing...' : 'Test Chat Model'}</span>
              </button>
            </div>

            <select
              aria-label="Select Ollama Chat Model"
              value={ollamaChatModel}
              onChange={(e) => {
                setOllamaChatModel(e.target.value);
                setChatTestResult(null);
              }}
              className="w-full px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-mono text-xs"
            >
              {chatModelDropdownOptions.map((name) => (
                <option key={`chat:${name}`} value={name}>
                  {name}
                </option>
              ))}
            </select>

            <input
              aria-label="Ollama Chat Model Name"
              value={ollamaChatModel}
              onChange={(e) => {
                setOllamaChatModel(e.target.value);
                setChatTestResult(null);
              }}
              placeholder={DEFAULT_OLLAMA_CHAT_MODEL}
              className="w-full px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-mono text-xs"
            />

            {chatTestResult && (
              <div
                className={`text-[11px] p-2 rounded border ${
                  chatTestResult.ok
                    ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50/70 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-200'
                    : 'border-red-300 dark:border-red-800 bg-red-50/70 dark:bg-red-950/30 text-red-700 dark:text-red-300'
                }`}
              >
                {chatTestResult.message}
              </div>
            )}
          </div>

          {/* Embedding Model (/api/embed) */}
          <div className="p-3 rounded-md border border-zinc-200 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-900/30 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="font-semibold text-xs text-zinc-900 dark:text-zinc-100">
                  Embedding Model
                </div>
                <div className="text-[11px] text-zinc-500 dark:text-zinc-400 font-mono">
                  Endpoint: /api/embed · Default: {DEFAULT_OLLAMA_EMBEDDING_MODEL}
                </div>
              </div>
              <button
                type="button"
                disabled={testingEmbedding}
                onClick={handleTestEmbeddingModel}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-[11px] font-medium disabled:opacity-50 shrink-0"
              >
                {testingEmbedding && <Loader2 className="w-3 h-3 animate-spin" />}
                <span>{testingEmbedding ? 'Testing...' : 'Test Embedding Model'}</span>
              </button>
            </div>

            <select
              aria-label="Select Ollama Embedding Model"
              value={ollamaEmbeddingModel}
              onChange={(e) => {
                setOllamaEmbeddingModel(e.target.value);
                setEmbeddingTestResult(null);
              }}
              className="w-full px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-mono text-xs"
            >
              {embeddingModelDropdownOptions.map((name) => (
                <option key={`embed:${name}`} value={name}>
                  {name}
                </option>
              ))}
            </select>

            <input
              aria-label="Ollama Embedding Model Name"
              value={ollamaEmbeddingModel}
              onChange={(e) => {
                setOllamaEmbeddingModel(e.target.value);
                setEmbeddingTestResult(null);
              }}
              placeholder={DEFAULT_OLLAMA_EMBEDDING_MODEL}
              className="w-full px-2.5 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-mono text-xs"
            />

            {embeddingTestResult && (
              <div
                className={`text-[11px] p-2 rounded border ${
                  embeddingTestResult.ok
                    ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50/70 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-200'
                    : 'border-red-300 dark:border-red-800 bg-red-50/70 dark:bg-red-950/30 text-red-700 dark:text-red-300'
                }`}
              >
                {embeddingTestResult.message}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* OpenAI-Compatible Endpoint */}
      <div className="p-4 rounded-md border border-zinc-200 dark:border-zinc-800 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 font-semibold text-sm text-zinc-900 dark:text-zinc-100">
            <Server className="w-4 h-4 text-zinc-600 dark:text-zinc-300" />
            <span>OpenAI-Compatible Endpoint (LM Studio / Custom)</span>
          </div>
          {openaiUrl.trim() && (
            <button
              type="button"
              disabled={testingOpenai}
              onClick={handleTestOpenai}
              className="px-3 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium disabled:opacity-50"
            >
              {testingOpenai ? 'Testing...' : 'Test Endpoint'}
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block font-medium text-zinc-600 dark:text-zinc-400 mb-1">
              Base or Chat Completions URL
            </label>
            <input
              value={openaiUrl}
              onChange={(e) => setOpenaiUrl(e.target.value)}
              placeholder="http://localhost:1234/v1"
              className="w-full px-3 py-2 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-mono"
            />
          </div>

          <div>
            <label className="block font-medium text-zinc-600 dark:text-zinc-400 mb-1">
              Model Name
            </label>
            <input
              value={openaiModel}
              onChange={(e) => setOpenaiModel(e.target.value)}
              placeholder="qwen2.5-14b-instruct"
              className="w-full px-3 py-2 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-mono"
            />
          </div>
        </div>

        <div>
          <div className="flex items-center justify-between gap-2 mb-1">
            <label className="font-medium text-zinc-600 dark:text-zinc-400">
              API Key (Optional for local servers)
            </label>
            <div className="flex items-center gap-2">
              {savedKeyConfigured && !clearSavedKey && (
                <>
                  <span className="px-2 py-0.5 rounded text-[11px] font-medium border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300">
                    Key configured
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setClearSavedKey(true);
                      setOpenaiApiKey('');
                    }}
                    className="text-[11px] text-red-600 dark:text-red-400 hover:underline"
                  >
                    Clear Saved Key
                  </button>
                </>
              )}
              {clearSavedKey && (
                <button
                  type="button"
                  onClick={() => setClearSavedKey(false)}
                  className="text-[11px] text-amber-700 dark:text-amber-300 hover:underline"
                >
                  Saved key will be cleared on Save (Undo)
                </button>
              )}
            </div>
          </div>

          <div className="relative">
            <input
              type={showOpenaiApiKey ? 'text' : 'password'}
              value={openaiApiKey}
              onChange={(e) => {
                setOpenaiApiKey(e.target.value);
                if (e.target.value.trim()) setClearSavedKey(false);
              }}
              placeholder={
                savedKeyConfigured && !clearSavedKey
                  ? 'Leave blank to keep existing saved API key, or enter a new key...'
                  : 'sk-... (stored in your local SQLite profile settings)'
              }
              autoComplete="off"
              className="w-full pl-3 pr-9 py-2 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-mono"
            />
            <button
              type="button"
              onClick={() => setShowOpenaiApiKey((v) => !v)}
              aria-label={showOpenaiApiKey ? 'Hide API key' : 'Show API key'}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200"
            >
              {showOpenaiApiKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
          </div>
          <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1">
            Keys are never returned in plaintext to the browser or written to JSON snapshots. Leave blank when saving to keep your current key unchanged.
          </p>
        </div>
      </div>

      {/* Google Gemini (Server-side environment) */}
      <div className="p-4 rounded-md border border-zinc-200 dark:border-zinc-800 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 font-semibold text-sm text-zinc-900 dark:text-zinc-100">
            <Sparkles className="w-4 h-4 text-blue-600" />
            <span>Google Gemini (Server Environment)</span>
          </div>
          <span
            className={`px-2 py-0.5 rounded text-[11px] font-medium border ${
              stats?.gemini_configured
                ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300'
                : 'border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-zinc-500'
            }`}
          >
            {stats?.gemini_configured ? 'Server Key Detected' : 'Not Configured'}
          </span>
        </div>

        <div>
          <label className="block font-medium text-zinc-600 dark:text-zinc-400 mb-1">
            Preferred Gemini Model
          </label>
          <select
            value={geminiModel}
            onChange={(e) => setGeminiModel(e.target.value)}
            className="w-full px-3 py-2 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-mono"
          >
            {GEMINI_MODEL_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div>
        <button
          type="button"
          disabled={saving}
          onClick={handleSaveAll}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-md bg-blue-600 text-white hover:bg-blue-700 font-medium disabled:opacity-50"
        >
          <Save className="w-3.5 h-3.5" />
          <span>{saving ? 'Saving...' : 'Save AI Connection Settings'}</span>
        </button>
      </div>
    </div>
  );
};
