import { APICallError, generateText, jsonSchema, NoObjectGeneratedError, Output, type JSONSchema7, type ModelMessage, type ToolSet } from 'ai';
import { z } from 'zod';
import {
  getGeoModelConnection,
  GeoSettingsError,
} from '../geo/connection-settings';
import { createLanguageModel, structuredProviderOptions } from '../models/ai-sdk';
import type { ModelProviderId } from '../models/providers';
import type { ChatMessage, LLMCompletionRequest, LLMCompletionResult, LLMTransport, ToolCallRequest } from './types';

export interface ModelTransportConfig {
  provider: ModelProviderId;
  baseURL: string;
  apiKey: string;
  models: string[];
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const FALLBACK_CODES = new Set([400, 404, 408, 429, 500, 502, 503, 504]);
const cleanEnv = (v?: string) => (v ? v.trim().replace(/^["']|["']$/g, '') : '');
/** Highest output budget a cut-off retry asks for; larger requests risk an HTTP 400 on some providers. */
export const BOOSTED_TOKEN_CAP = 16_384;

/** One larger output budget after a token-limit cut-off, or null when there is no headroom left. */
export function boostedTokenBudget(current?: number): number | null {
  if (current === undefined) return BOOSTED_TOKEN_CAP;
  if (current >= BOOSTED_TOKEN_CAP) return null;
  return Math.min(BOOSTED_TOKEN_CAP, Math.max(current * 2, current + 1024));
}
/** Assistant turns carry the AI SDK's own copy so reasoning and provider signatures (e.g. Gemini) round-trip. */
const SDK_MESSAGES = 'sdkMessages';

function parseArguments(text: string): unknown {
  try { return JSON.parse(text || '{}'); } catch { return {}; }
}

function toSdkMessages(messages: ChatMessage[]): ModelMessage[] {
  const toolNames = new Map<string, string>();
  const out: ModelMessage[] = [];
  for (const message of messages) {
    if (message.role === 'system' || message.role === 'user') {
      out.push({ role: message.role, content: message.content });
    } else if (message.role === 'assistant') {
      for (const call of message.tool_calls ?? []) toolNames.set(call.id, call.function.name);
      const saved = message[SDK_MESSAGES];
      if (Array.isArray(saved)) {
        out.push(...(saved as ModelMessage[]).filter((m) => m.role === 'assistant'));
        continue;
      }
      out.push({ role: 'assistant', content: [
        ...(message.content ? [{ type: 'text' as const, text: message.content }] : []),
        ...(message.tool_calls ?? []).map((call) => ({ type: 'tool-call' as const, toolCallId: call.id, toolName: call.function.name, input: parseArguments(call.function.arguments) })),
      ] });
    } else if (message.role === 'tool') {
      out.push({ role: 'tool', content: [{ type: 'tool-result', toolCallId: message.tool_call_id,
        toolName: toolNames.get(message.tool_call_id) ?? 'unknown', output: { type: 'text', value: message.content } }] });
    }
  }
  return out;
}

export function createModelTransport(config: ModelTransportConfig): LLMTransport {
  const models = [...new Set(config.models.filter(Boolean))];
  if (!config.apiKey || !config.baseURL || !models.length) {
    throw new GeoSettingsError(
      'model_not_configured',
      400,
      undefined,
      'Model connection is missing base URL, model name, or API key.',
    );
  }
  const timeoutMs = config.timeoutMs ?? 120_000;

  return {
    provider: config.provider,
    async complete(req: LLMCompletionRequest): Promise<LLMCompletionResult> {
      const isEn = req.uiLanguage === 'en';
      if (req.signal?.aborted) {
        throw new Error(isEn ? 'The model request was cancelled.' : '模型请求已取消。');
      }
      // The hub validates tool arguments itself, so the SDK only forwards the JSON Schema.
      const tools: ToolSet | undefined = req.tools?.length
        ? Object.fromEntries(req.tools.map((t) => [t.name, { description: t.description, inputSchema: jsonSchema(z.toJSONSchema(t.parameters, { unrepresentable: 'any' }) as JSONSchema7) }]))
        : undefined;

      for (let idx = 0; idx < models.length; idx += 1) {
        if (req.signal?.aborted) {
          throw new Error(isEn ? 'The model request was cancelled.' : '模型请求已取消。');
        }
        const model = models[idx];
        const hasFallback = idx < models.length - 1;
        const controller = new AbortController();
        if (req.signal?.aborted) controller.abort();
        const timer = setTimeout(() => controller.abort(), hasFallback ? Math.min(timeoutMs, 90_000) : timeoutMs);
        const onAbort = () => controller.abort();
        req.signal?.addEventListener('abort', onAbort, { once: true });
        const start = Date.now();
        let retryPromptTokens = 0;
        let retryCompletionTokens = 0;
        try {
          const languageModel = createLanguageModel({ provider: config.provider, baseURL: config.baseURL, apiKey: config.apiKey, model }, config.fetchImpl);
          const useDeepSeekThinking = Boolean(req.jsonMode && !tools && req.thinking && config.provider === 'deepseek');
          const providerOptions =
            req.jsonMode && !tools
              ? useDeepSeekThinking
                ? { deepseek: { thinking: { type: 'enabled' as const } } }
                : structuredProviderOptions[config.provider as keyof typeof structuredProviderOptions]
              : undefined;
          let maxOutputTokens = useDeepSeekThinking ? Math.max(req.maxTokens ?? 16384, 16384) : req.maxTokens;
          const call = () => generateText({
            model: languageModel,
            messages: toSdkMessages(req.messages),
            allowSystemInMessages: true,
            tools,
            ...(req.jsonMode && !tools ? { output: Output.json() } : {}),
            ...(providerOptions ? { providerOptions } : {}),
            ...(!useDeepSeekThinking && req.temperature !== undefined ? { temperature: req.temperature } : {}),
            maxOutputTokens,
            maxRetries: 0,
            abortSignal: controller.signal,
          });
          let result: Awaited<ReturnType<typeof call>> | undefined;
          let budgetBoosted = false;
          for (let netAttempt = 0; netAttempt < 2 && !result; netAttempt += 1) {
            try {
              result = await call();
            } catch (callError) {
              // Truncated JSON is a token-limit cut-off, not a formatting slip; invalid JSON goes back to the hub for repair.
              if (NoObjectGeneratedError.isInstance(callError)) {
                if (callError.finishReason === 'length') {
                  // Retry the same model once with more room before giving up on it.
                  const boosted = budgetBoosted ? null : boostedTokenBudget(maxOutputTokens);
                  if (boosted !== null) {
                    retryPromptTokens += callError.usage?.inputTokens ?? 0;
                    retryCompletionTokens += callError.usage?.outputTokens ?? 0;
                    budgetBoosted = true;
                    maxOutputTokens = boosted;
                    netAttempt -= 1; // a budget retry is not a network retry
                    continue;
                  }
                  throw new Error(`Model JSON was cut off (${config.provider}/${model}); no partial result was accepted.`);
                }
                const promptTokens = (callError.usage?.inputTokens ?? 0) + retryPromptTokens || undefined;
                const completionTokens = (callError.usage?.outputTokens ?? 0) + retryCompletionTokens || undefined;
                return { message: { role: 'assistant', content: callError.text ?? '' }, model: callError.response?.modelId || model,
                  latencyMs: Date.now() - start, promptTokens, completionTokens,
                  ...(callError.finishReason ? { finishReason: callError.finishReason } : {}) };
              }
              const isNetworkError = !APICallError.isInstance(callError) || callError.statusCode === undefined;
              if (controller.signal.aborted || netAttempt === 1 || !isNetworkError) throw callError;
            }
          }
          if (!result) throw new Error(isEn ? 'The model call failed.' : '模型调用失败。');
          const toolCalls: ToolCallRequest[] = result.toolCalls.map((c) => ({ id: c.toolCallId, type: 'function', function: { name: c.toolName, arguments: JSON.stringify(c.input ?? {}) } }));
          // Keep only assistant messages in [SDK_MESSAGES] so SDK-synthesized tool-error messages on invalid calls never duplicate hub tool responses.
          const assistantSdkMessages = result.response.messages.filter((m) => m.role === 'assistant');
          const promptTokens =
            result.usage.inputTokens !== undefined || retryPromptTokens > 0
              ? (result.usage.inputTokens ?? 0) + retryPromptTokens
              : undefined;
          const completionTokens =
            result.usage.outputTokens !== undefined || retryCompletionTokens > 0
              ? (result.usage.outputTokens ?? 0) + retryCompletionTokens
              : undefined;
          return {
            message: { role: 'assistant', content: result.text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}), [SDK_MESSAGES]: assistantSdkMessages },
            model: result.response.modelId || model,
            latencyMs: Date.now() - start,
            promptTokens,
            completionTokens,
            ...(result.finishReason ? { finishReason: result.finishReason } : {}),
          };
        } catch (error) {
          if (req.signal?.aborted) throw new Error(isEn ? 'The model request was cancelled.' : '模型请求已取消。');
          const status = APICallError.isInstance(error) ? error.statusCode : undefined;
          if (status !== undefined) {
            if (hasFallback && FALLBACK_CODES.has(status)) continue;
            throw new Error(isEn
              ? `The model service returned HTTP ${status} (${config.provider}/${model}).`
              : `模型服务返回 HTTP ${status}（${config.provider}/${model}）。`);
          }
          if (hasFallback) continue;
          if (error instanceof Error) {
            const cause = (error as Error & { cause?: { code?: string; message?: string } }).cause;
            const detail = cause?.code || cause?.message;
            throw new Error(detail ? `${error.message} (${detail})` : error.message);
          }
          throw new Error(isEn ? 'The model call failed.' : '模型调用失败。');
        } finally {
          clearTimeout(timer);
          req.signal?.removeEventListener('abort', onAbort);
        }
      }
      throw new Error(isEn ? 'No candidate model is available right now. Please try again later.' : '所有候选模型均暂不可用，请稍后重试。');
    },
  };
}

function isOfficialProviderHost(baseURL: string, hostSuffix: string): boolean {
  try {
    const host = new URL(baseURL).hostname.toLowerCase();
    return host === hostSuffix || host.endsWith(`.${hostSuffix}`);
  } catch {
    return false;
  }
}

export function resolveAgentTransport(role: 'default' | 'fast' = 'default', preferredProvider?: 'gemini' | 'deepseek'): LLMTransport {
  const saved = getGeoModelConnection();
  const savedGeminiKey =
    saved.configured && saved.provider === 'gemini' && saved.apiKey && isOfficialProviderHost(saved.baseURL, 'googleapis.com')
      ? saved.apiKey
      : '';
  const savedDeepseekKey =
    saved.configured && saved.provider === 'deepseek' && saved.apiKey && isOfficialProviderHost(saved.baseURL, 'deepseek.com')
      ? saved.apiKey
      : '';
  // Never alias generic OPENGEO_LLM_API_KEY to DeepSeek or Gemini; that key belongs strictly to OPENGEO_LLM_BASE_URL.
  const geminiKey = cleanEnv(process.env.GEMINI_API_KEY) || savedGeminiKey;
  const deepseekKey = cleanEnv(process.env.DEEPSEEK_API_KEY) || savedDeepseekKey;

  if (preferredProvider === 'gemini') {
    if (!geminiKey) {
      throw new GeoSettingsError(
        'model_not_configured',
        400,
        undefined,
        'Gemini model connection or GEMINI_API_KEY is not configured.',
      );
    }
    const savedGemini = saved.configured && saved.provider === 'gemini' ? saved.model : '';
    const models = role === 'fast'
      ? ['gemini-3.5-flash-lite', 'gemini-3.6-flash']
      : [savedGemini || 'gemini-3.8-flash', 'gemini-3.6-flash'];
    return createModelTransport({ provider: 'gemini', baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: geminiKey, models });
  }
  if (preferredProvider === 'deepseek') {
    if (!deepseekKey) {
      throw new GeoSettingsError(
        'model_not_configured',
        400,
        undefined,
        'DeepSeek model connection or DEEPSEEK_API_KEY is not configured.',
      );
    }
    const savedDeepseek = saved.configured && saved.provider === 'deepseek' ? saved.model : '';
    const models = role === 'fast'
      ? ['deepseek-flash']
      : [savedDeepseek || 'deepseek-flash', 'deepseek-flash'];
    return createModelTransport({ provider: 'deepseek', baseURL: 'https://api.deepseek.com', apiKey: deepseekKey, models });
  }
  if (saved.configured && saved.apiKey && saved.baseURL) {
    if (saved.source !== 'saved' && saved.provider === 'deepseek' && deepseekKey) return resolveAgentTransport(role, 'deepseek');
    const models = saved.provider === 'gemini' ? [saved.model, 'gemini-3.6-flash'] : saved.provider === 'deepseek' ? [saved.model, 'deepseek-flash'] : [saved.model];
    return createModelTransport({ provider: saved.provider, baseURL: saved.baseURL, apiKey: saved.apiKey, models });
  }
  if (deepseekKey) return resolveAgentTransport(role, 'deepseek');
  if (geminiKey) return resolveAgentTransport(role, 'gemini');
  throw new GeoSettingsError(
    'model_not_configured',
    400,
    undefined,
    'No AI model connection configured (Gemini, DeepSeek, or OpenAI-compatible API).',
  );
}
