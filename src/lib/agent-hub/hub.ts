import { repairJson } from '@toolsycc/json-repair';
import { z } from 'zod';
import { createGuardrailInterceptor, createProgressInterceptor, createTelemetryInterceptor, type AgentTelemetrySnapshot } from './interceptors';
import { boostedTokenBudget, resolveAgentTransport } from './transport';
import type { AgentInterceptor, AgentRunContext, AgentSpec, ChatMessage, HumanProgressStep, LLMCompletionResult, LLMTransport } from './types';

function extractJsonText(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) return fenced[1].trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  return start >= 0 && end > start ? trimmed.slice(start, end + 1) : trimmed;
}

function parseAgentJson(raw: string): unknown {
  const candidate = extractJsonText(raw);
  try {
    return JSON.parse(candidate);
  } catch (err) {
    const repaired = repairJson(candidate, { returnObject: true });
    if (repaired && typeof repaired === 'object') {
      return repaired;
    }
    throw err;
  }
}

/** A reply the token limit cut off: never repaired into a shorter, valid-looking object. */
function isCutOff(res: LLMCompletionResult): boolean {
  return res.finishReason === 'length' && !res.message.tool_calls?.length;
}

/** Tool failures go back to the model as data; keep them short and free of stack traces. */
function toolErrorText(prefix: string, error: unknown): string {
  const detail = error instanceof z.ZodError
    ? error.issues.slice(0, 3).map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`).join('; ')
    : error instanceof Error ? error.message : String(error);
  return `${prefix}: ${detail}`.slice(0, 400);
}

export interface AgentRunOptions {
  projectId: string;
  transport?: LLMTransport;
  preferredProvider?: 'gemini' | 'deepseek';
  allowWriteTools?: boolean;
  interceptors?: AgentInterceptor[];
  onProgress?: (step: HumanProgressStep) => void;
  signal?: AbortSignal;
  /** Language for user-visible progress and errors; omitted keeps the original Chinese wording. */
  uiLanguage?: 'en' | 'zh';
}

export interface AgentRunResult<TOutput> {
  output: TOutput;
  model: string;
  progress: HumanProgressStep[];
  telemetry: AgentTelemetrySnapshot;
}

export interface AgentBatchOptions<TInput = unknown> extends AgentRunOptions {
  /** Max parallel workers executing shards concurrently (defaults to 4). */
  concurrency?: number;
  /** Optional human-friendly label for each shard in progress logs. */
  shardLabel?: (input: TInput, index: number, total: number) => string;
  /**
   * Opt-in: keep the shards that succeeded when others fail, as long as at least `minSuccess`
   * succeed. Without it the batch fails on the first error (the original behavior).
   */
  allowPartial?: { minSuccess: number };
}

export interface AgentBatchFailure {
  index: number;
  message: string;
}

export interface AgentBatchResult<TOutput> {
  /** Successful runs in input order. Without `allowPartial` this is every input. */
  results: AgentRunResult<TOutput>[];
  outputs: TOutput[];
  /** Input position of each entry in `results` / `outputs`. */
  indices: number[];
  /** Inputs that failed (only ever non-empty with `allowPartial`). */
  failures: AgentBatchFailure[];
  progress: HumanProgressStep[];
  telemetry: AgentTelemetrySnapshot;
}

export interface AgentMapReduceOptions<TMapInput, TMapOutput, TReduceInput, TReduceOutput>
  extends AgentRunOptions {
  mapSpec: string | AgentSpec<TMapInput, TMapOutput>;
  mapInputs: TMapInput[];
  reduceSpec: string | AgentSpec<TReduceInput, TReduceOutput>;
  buildReduceInput: (mapped: TMapOutput[], rawResults: AgentRunResult<TMapOutput>[]) => TReduceInput;
  concurrency?: number;
  shardLabel?: (input: TMapInput, index: number, total: number) => string;
  /** Optional transport override for the reduce phase if different from map. */
  reduceTransport?: LLMTransport;
  /** Opt-in partial map phase; see AgentBatchOptions.allowPartial. */
  allowPartial?: { minSuccess: number };
}

export interface AgentMapReduceResult<TMapOutput, TReduceOutput> {
  mapped: AgentRunResult<TMapOutput>[];
  /** Input position of each entry in `mapped`. */
  mapIndices: number[];
  mapFailures: AgentBatchFailure[];
  reduced: AgentRunResult<TReduceOutput>;
  output: TReduceOutput;
  progress: HumanProgressStep[];
  telemetry: AgentTelemetrySnapshot;
}

function aggregateTelemetry(
  agentId: string,
  snapshots: Array<AgentTelemetrySnapshot | undefined>,
  wallMs: number,
): AgentTelemetrySnapshot {
  const valid = snapshots.filter((s): s is AgentTelemetrySnapshot => Boolean(s));
  const models = [...new Set(valid.map((s) => s.model).filter(Boolean))];
  return {
    agentId,
    model: models.join(', '),
    turns: valid.reduce((sum, s) => sum + s.turns, 0),
    toolCalls: valid.reduce((sum, s) => sum + s.toolCalls, 0),
    totalMs: wallMs,
    promptTokens: valid.reduce((sum, s) => sum + s.promptTokens, 0),
    completionTokens: valid.reduce((sum, s) => sum + s.completionTokens, 0),
  };
}

/** Micro-kernel Strategy Registry + Template ReAct Loop + AOP Interceptor Chain. */
export class AgentHub {
  private readonly specs = new Map<string, AgentSpec<any, any>>();

  register<TInput, TOutput>(spec: AgentSpec<TInput, TOutput>): this {
    this.specs.set(spec.id, spec);
    return this;
  }

  get<TInput = unknown, TOutput = unknown>(id: string): AgentSpec<TInput, TOutput> {
    const spec = this.specs.get(id);
    if (!spec) throw new Error(`未注册的 Agent 策略：${id}`);
    return spec;
  }

  async run<TInput, TOutput>(specOrId: string | AgentSpec<TInput, TOutput>, input: TInput, options: AgentRunOptions): Promise<AgentRunResult<TOutput>> {
    const spec = typeof specOrId === 'string' ? this.get<TInput, TOutput>(specOrId) : specOrId;
    const isEn = options.uiLanguage === 'en';
    const title = isEn ? spec.titleEn ?? spec.title : spec.title;
    const ctx: AgentRunContext = { projectId: options.projectId, signal: options.signal };
    const transport = options.transport ?? resolveAgentTransport(spec.role ?? 'default', options.preferredProvider);
    const progressAspect = createProgressInterceptor(options.onProgress, options.uiLanguage);
    const telemetryAspect = createTelemetryInterceptor();
    const aspects: AgentInterceptor[] = [
      progressAspect.interceptor,
      createGuardrailInterceptor({ expectedProjectId: options.projectId, allowWriteTools: options.allowWriteTools, uiLanguage: options.uiLanguage }),
      telemetryAspect.interceptor,
      ...(options.interceptors ?? []),
    ];

    const tools = spec.tools?.(input, ctx) ?? [];
    const toolMap = new Map(tools.map((t) => [t.name, t]));
    const { system, user } = spec.buildPrompt(input, ctx);
    const messages: ChatMessage[] = [
      { role: 'system', content: `${system}\n\n完成后请严格输出符合以下 JSON Schema 的纯 JSON 对象（不要输出额外说明）：\n${JSON.stringify(z.toJSONSchema(spec.outputSchema))}` },
      { role: 'user', content: user },
    ];

    const startedAt = Date.now();
    let toolCallsCount = 0, promptTokens = 0, completionTokens = 0, activeModel = '', corrections = 0, forceJsonOnly = false;
    let tokenBudget = spec.maxTokens;
    const maxTurns = spec.maxTurns ?? 6;

    const finish = async (output: TOutput, turn: number): Promise<AgentRunResult<TOutput>> => {
      const totalMs = Date.now() - startedAt;
      for (const a of aspects) await a.afterRun?.({ agentId: spec.id, title, model: activeModel, turns: turn, toolCalls: toolCallsCount, totalMs, promptTokens, completionTokens });
      return { output, model: activeModel, progress: progressAspect.steps, telemetry: telemetryAspect.records[0] };
    };

    const checkAborted = () => {
      if (ctx.signal?.aborted) {
        throw new Error(isEn ? 'The task was cancelled.' : '任务已取消。');
      }
    };

    try {
      checkAborted();
      for (const a of aspects) await a.beforeRun?.({ agentId: spec.id, title, projectId: ctx.projectId });

      for (let turn = 1; turn <= maxTurns; turn += 1) {
        checkAborted();
        // The last turn of a multi-turn tool agent is a forced final answer: no more tools, JSON only.
        const finalForcedTurn = turn === maxTurns && maxTurns > 1 && tools.length > 0 && !forceJsonOnly;
        if (finalForcedTurn) {
          messages.push({ role: 'user', content: 'The tool budget is used up. Do not call any tools; output the final JSON object now.' });
        }
        const activeTools = !forceJsonOnly && !finalForcedTurn && tools.length ? tools : undefined;
        const complete = () => transport.complete({ messages, tools: activeTools, jsonMode: !activeTools, thinking: spec.thinking, temperature: spec.temperature ?? 0.2, maxTokens: tokenBudget, signal: ctx.signal, uiLanguage: options.uiLanguage });
        let res = await complete();
        activeModel = res.model;
        promptTokens += res.promptTokens ?? 0;
        completionTokens += res.completionTokens ?? 0;
        if (isCutOff(res)) {
          // Retry once with more room; a second cut-off fails loudly instead of being repaired.
          const boosted = boostedTokenBudget(tokenBudget);
          if (boosted !== null) {
            tokenBudget = boosted;
            res = await complete();
            activeModel = res.model;
            promptTokens += res.promptTokens ?? 0;
            completionTokens += res.completionTokens ?? 0;
          }
          if (isCutOff(res)) {
            throw new Error(isEn
              ? 'The model reply was cut off by its token limit; no partial result was used.'
              : '模型输出被长度上限截断，未采用任何不完整结果。');
          }
        }

        if (res.message.tool_calls?.length) {
          messages.push(res.message);
          for (const call of res.message.tool_calls) {
            checkAborted();
            const tool = toolMap.get(call.function.name);
            if (!tool) {
              messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ error: '未知工具' }) });
              continue;
            }
            let parsedArgs: unknown;
            try {
              parsedArgs = tool.parameters.parse(JSON.parse(call.function.arguments || '{}'));
            } catch (argError) {
              // A malformed call is the model's mistake: tell it and let it continue.
              messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ error: toolErrorText(`Invalid arguments for ${tool.name}`, argError) }) });
              continue;
            }
            // Guardrail aspects throw on purpose: a blocked call must fail the whole run.
            for (const a of aspects) await a.beforeToolCall?.({ agentId: spec.id, tool, args: parsedArgs, turn, projectId: ctx.projectId });
            const t0 = Date.now();
            let result: unknown;
            try {
              result = await tool.execute(parsedArgs, ctx);
            } catch (toolError) {
              if (ctx.signal?.aborted) throw toolError;
              result = { error: toolErrorText(`${tool.name} failed`, toolError) };
            }
            toolCallsCount += 1;
            for (const a of aspects) await a.afterToolCall?.({ agentId: spec.id, tool, args: parsedArgs, durationMs: Date.now() - t0, turn });
            messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
          }
          continue;
        }

        let parsedJson: unknown;
        try { parsedJson = parseAgentJson(res.message.content ?? ''); }
        catch {
          if (corrections < 2 && turn < maxTurns) { corrections += 1; forceJsonOnly = true; messages.push(res.message, { role: 'user', content: '返回内容不是合法 JSON，请只输出纯 JSON 对象。' }); continue; }
          throw new Error(isEn ? 'The model reply could not be parsed as valid JSON.' : '返回结果格式无法解析为有效 JSON。');
        }

        const schemaCheck = spec.outputSchema.safeParse(parsedJson);
        const domainIssue = schemaCheck.success ? spec.validate?.(schemaCheck.data, input, ctx) : null;
        if (!schemaCheck.success || domainIssue) {
          const firstIssue = schemaCheck.error?.issues[0];
          const issueDetail = firstIssue
            ? `${firstIssue.path.join('.') || 'root'}${firstIssue.message ? ` (${firstIssue.message})` : ''}`
            : 'root';
          const reason = domainIssue ?? `字段不符合要求：${issueDetail}`;
          if (corrections < 2 && turn < maxTurns) { corrections += 1; forceJsonOnly = true; messages.push(res.message, { role: 'user', content: `结果未通过确定性校验（${reason}），请修正后重新输出 JSON。` }); continue; }
          if (schemaCheck.success && spec.salvage) {
            const salvaged = spec.salvage(schemaCheck.data, input, ctx);
            const recheck = salvaged ? spec.outputSchema.safeParse(salvaged) : null;
            if (recheck?.success && !spec.validate?.(recheck.data, input, ctx)) return await finish(recheck.data, turn);
          }
          throw new Error(isEn ? `The result failed the deterministic checks: ${reason}` : `结果未通过确定性校验：${reason}`);
        }

        return await finish(schemaCheck.data, turn);
      }
      throw new Error(isEn
        ? `No final answer after the maximum of ${maxTurns} turns.`
        : `超过最大推理轮数（${maxTurns} 轮）仍未收敛。`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : isEn ? 'Execution error' : '执行异常';
      for (const a of aspects) await a.onError?.({ agentId: spec.id, title, message: msg });
      throw error;
    }
  }

  /**
   * Executes an array of independent shard inputs against a registered AgentSpec with bounded
   * concurrency while preserving input order, guardrails, telemetry, and human progress logs.
   */
  async runBatch<TInput, TOutput>(
    specOrId: string | AgentSpec<TInput, TOutput>,
    inputs: TInput[],
    options: AgentBatchOptions<TInput>,
  ): Promise<AgentBatchResult<TOutput>> {
    const spec = typeof specOrId === 'string' ? this.get<TInput, TOutput>(specOrId) : specOrId;
    const isEn = options.uiLanguage === 'en';
    const title = isEn ? spec.titleEn ?? spec.title : spec.title;
    const startedAt = Date.now();
    const progress: HumanProgressStep[] = [];
    const emit = (step: HumanProgressStep) => {
      progress.push(step);
      options.onProgress?.(step);
    };

    if (!inputs.length) {
      return {
        results: [],
        outputs: [],
        indices: [],
        failures: [],
        progress,
        telemetry: aggregateTelemetry(spec.id, [], 0),
      };
    }

    const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, inputs.length));
    emit({
      at: new Date().toISOString(),
      agentId: spec.id,
      kind: 'start',
      message: isEn
        ? `Running ${inputs.length} "${title}" tasks in parallel (up to ${concurrency} at a time)…`
        : `正在并发调度 ${inputs.length} 个「${title}」子任务（并发度 ${concurrency}）…`,
    });

    const settled: Array<AgentRunResult<TOutput> | undefined> = new Array(inputs.length);
    const failures: AgentBatchFailure[] = [];
    let nextIndex = 0;
    // Once the batch is cancelled or has already failed, no new shard is started.
    let stopped = false;

    const worker = async () => {
      while (!stopped) {
        if (options.signal?.aborted) {
          stopped = true;
          throw new Error(isEn ? 'The parallel tasks were cancelled.' : '并发任务已取消。');
        }
        const idx = nextIndex;
        if (idx >= inputs.length) return;
        nextIndex += 1;

        const item = inputs[idx];
        const label = options.shardLabel?.(item, idx, inputs.length) ?? `#${idx + 1}/${inputs.length}`;
        try {
          settled[idx] = await this.run(spec, item, {
            projectId: options.projectId,
            transport: options.transport,
            preferredProvider: options.preferredProvider,
            allowWriteTools: options.allowWriteTools,
            interceptors: options.interceptors,
            signal: options.signal,
            uiLanguage: options.uiLanguage,
            onProgress: (step) => {
              if (step.kind === 'done' || step.kind === 'tool' || step.kind === 'error') {
                emit({ ...step, message: `[${label}] ${step.message}` });
              }
            },
          });
        } catch (error) {
          if (!options.allowPartial || options.signal?.aborted) {
            stopped = true;
            throw error;
          }
          failures.push({ index: idx, message: error instanceof Error ? error.message : String(error) });
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    const indices: number[] = [];
    const results: AgentRunResult<TOutput>[] = [];
    settled.forEach((res, idx) => {
      if (res) {
        indices.push(idx);
        results.push(res);
      }
    });
    failures.sort((a, b) => a.index - b.index);

    if (options.allowPartial) {
      const minSuccess = Math.max(1, Math.floor(options.allowPartial.minSuccess));
      if (results.length < minSuccess) {
        const firstReason = failures[0]?.message ?? '';
        throw new Error(isEn
          ? `Only ${results.length} of ${inputs.length} "${title}" tasks succeeded (need ${minSuccess}). ${firstReason}`.trim()
          : `「${title}」仅 ${results.length}/${inputs.length} 个子任务成功（至少需要 ${minSuccess} 个）。${firstReason}`.trim());
      }
    }

    const wallMs = Date.now() - startedAt;
    emit({
      at: new Date().toISOString(),
      agentId: spec.id,
      kind: 'done',
      message: failures.length
        ? isEn
          ? `${results.length} of ${inputs.length} "${title}" tasks finished; ${failures.length} failed and were left out (${(wallMs / 1000).toFixed(1)}s).`
          : `${inputs.length} 个「${title}」子任务中 ${results.length} 个完成，${failures.length} 个失败已跳过（用时 ${(wallMs / 1000).toFixed(1)} 秒）。`
        : isEn
          ? `All ${inputs.length} "${title}" tasks finished (${(wallMs / 1000).toFixed(1)}s).`
          : `${inputs.length} 个「${title}」并发分片全部完成（用时 ${(wallMs / 1000).toFixed(1)} 秒）。`,
    });

    return {
      results,
      outputs: results.map((r) => r.output),
      indices,
      failures,
      progress,
      telemetry: aggregateTelemetry(
        spec.id,
        results.map((r) => r.telemetry),
        wallMs,
      ),
    };
  }

  /**
   * Unified Map-Reduce orchestrator on top of AgentHub: fans out independent shards in parallel
   * via `runBatch`, then synthesizes shard outputs via `reduceSpec` under the same AOP chain.
   */
  async mapReduce<TMapInput, TMapOutput, TReduceInput, TReduceOutput>(
    params: AgentMapReduceOptions<TMapInput, TMapOutput, TReduceInput, TReduceOutput>,
  ): Promise<AgentMapReduceResult<TMapOutput, TReduceOutput>> {
    const startedAt = Date.now();
    const progress: HumanProgressStep[] = [];
    const forward = (step: HumanProgressStep) => {
      progress.push(step);
      params.onProgress?.(step);
    };

    const mappedBatch = await this.runBatch(params.mapSpec, params.mapInputs, {
      projectId: params.projectId,
      transport: params.transport,
      preferredProvider: params.preferredProvider,
      allowWriteTools: params.allowWriteTools,
      interceptors: params.interceptors,
      signal: params.signal,
      uiLanguage: params.uiLanguage,
      concurrency: params.concurrency,
      shardLabel: params.shardLabel,
      allowPartial: params.allowPartial,
      onProgress: forward,
    });

    const reduceInput = params.buildReduceInput(mappedBatch.outputs, mappedBatch.results);
    const reduced = await this.run(params.reduceSpec, reduceInput, {
      projectId: params.projectId,
      transport: params.reduceTransport ?? params.transport,
      preferredProvider: params.preferredProvider,
      allowWriteTools: params.allowWriteTools,
      interceptors: params.interceptors,
      signal: params.signal,
      uiLanguage: params.uiLanguage,
      onProgress: forward,
    });

    const mapId = typeof params.mapSpec === 'string' ? params.mapSpec : params.mapSpec.id;
    const reduceId = typeof params.reduceSpec === 'string' ? params.reduceSpec : params.reduceSpec.id;
    const wallMs = Date.now() - startedAt;

    return {
      mapped: mappedBatch.results,
      mapIndices: mappedBatch.indices,
      mapFailures: mappedBatch.failures,
      reduced,
      output: reduced.output,
      progress,
      telemetry: aggregateTelemetry(
        `${mapId}->${reduceId}`,
        [mappedBatch.telemetry, reduced.telemetry],
        wallMs,
      ),
    };
  }
}

export const defaultAgentHub = new AgentHub();
