/**
 * dsh-comfyui-studio — Agent tools & companion skill.
 *
 * Exposes the Host's existing ComfyUI workflow conversion, model inspection,
 * and generation pipeline to DeepSeek Harness agents via `ctx.tools.register`
 * and `ctx.skills.register`, with zero external `@deepseek-ai/*` runtime imports.
 */
import {
  buildTxt2ImgGraph,
  fetchModels,
  jobStatus,
  normalizeBaseUrl,
  normalizeParams,
  probeSystem,
} from './comfy.js';
import { submitGraph } from './studio-upstream.js';
import { applyOverrides, classifyModel } from './workflow.js';

const DEFAULT_WAIT_TIMEOUT_MS = 120_000;
const MIN_WAIT_TIMEOUT_MS = 1_000;
const MAX_WAIT_TIMEOUT_MS = 300_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;

export const COMFYUI_SKILL = Object.freeze({
  name: 'comfyui-studio',
  description: 'List saved ComfyUI workflows, inspect installed models or missing assets, and generate images directly in chat.',
  source: 'dsh-comfyui-studio',
  content: [
    '# ComfyUI Studio Agent Guide',
    '',
    'Use the `comfyui_*` tools to drive the connected ComfyUI server.',
    '',
    '## Recommended Flow',
    '1. **Discover workflows (`comfyui_list_workflows`)**: Call this when the user asks what workflows exist, wants to use a saved workflow by name, or before picking a workflow.',
    '2. **Check models & params (`comfyui_check_models`)**: Call this to inspect available checkpoints/UNet/GGUF/samplers/schedulers, or pass `workflow` to check `missingAssets`, `supported` status, `modelKind`, and current parameters.',
    '3. **Generate images (`comfyui_generate`)**:',
    '   - Pass `workflow` (e.g. `"simple.json"`) to run a saved workflow with overrides (`positive`, `negative`, `steps`, `cfg`, `seed`, `width`, `height`, `batchSize`, `sampler`, `scheduler`, `denoise`, `checkpoint`).',
    '   - Omit `workflow` to use the built-in txt2img graph (automatically picks the first installed checkpoint if `checkpoint` is omitted).',
    '   - `width` and `height` must be multiples of 8.',
    '   - Keep `wait: true` (default) to wait for completion and receive image `viewUrl`s; set `wait: false` only if the user explicitly wants queued submission without waiting.',
    '',
    '## Prompt Formatting by `modelKind`',
    '- `tags` (NoobAI, Illustrious, Anima, Pony, SDXL): use comma-separated English danbooru tags with quality tags first.',
    '- `natural` (Flux, SD3, Qwen-Image, Kolors, Hunyuan): use concise, descriptive natural-language English prose.',
    '- `both`: provide clear English tags or descriptive prose.',
    '',
    '## Presenting Results',
    '- When `comfyui_generate` returns `images`, share the `viewUrl`, `filename`, and `seed` clearly. Never fabricate URLs or claim missing models are installed.',
  ].join('\n'),
});

/**
 * @param {unknown} value raw error.
 * @returns {string} readable message.
 */
function messageOf(value) {
  return value instanceof Error ? value.message : String(value);
}

/**
 * @param {unknown} rawBase optional baseUrl override.
 * @param {string} defaultBaseUrl configured default.
 * @returns {string} normalized base URL.
 */
function resolveToolBase(rawBase, defaultBaseUrl) {
  const candidate = typeof rawBase === 'string' && rawBase.trim() !== '' ? rawBase : defaultBaseUrl;
  return normalizeBaseUrl(candidate);
}

/**
 * Build a same-origin `/comfyui-panel/view` URL for a generated image.
 * @param {string} routePrefix plugin route prefix.
 * @param {string} base normalized ComfyUI base URL.
 * @param {{ filename: string, subfolder?: string, type?: string }} image image coords.
 * @returns {string} relative same-origin URL.
 */
function buildViewUrl(routePrefix, base, image) {
  const query = new URLSearchParams({
    base,
    filename: image.filename,
    subfolder: image.subfolder ?? '',
    type: image.type ?? 'output',
  });
  return `${routePrefix}/view?${query.toString()}`;
}

/**
 * Sleep for `ms` milliseconds, aborting early when `signal` fires.
 * @param {number} ms delay in ms.
 * @param {AbortSignal} [signal] abort signal.
 * @returns {Promise<void>}
 */
function sleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(new Error('generation aborted'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal !== undefined) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('generation aborted'));
    };
    if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Clamp wait timeout to a safe integer range.
 * @param {unknown} value raw timeout.
 * @returns {number} clamped ms.
 */
function clampWaitTimeout(value) {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return DEFAULT_WAIT_TIMEOUT_MS;
  return Math.max(MIN_WAIT_TIMEOUT_MS, Math.min(MAX_WAIT_TIMEOUT_MS, Math.trunc(num)));
}

/**
 * Create the three ComfyUI Agent tool definitions bound to Host services.
 * @param {{
 *   options: { defaultBaseUrl: string, requestTimeoutMs: number },
 *   routePrefix: string,
 *   cachedWorkflowList: (base: string, timeoutMs: number) => Promise<any[]>,
 *   loadWorkflow: (base: string, name: string, timeoutMs: number) => Promise<{ raw: any, converted: any, summary: any, name: string, revision: number }>,
 *   refreshWorkflowCaches: (base: string) => void,
 *   applyWorkflowPreset: (name: string, graph: Record<string, any>, params: any) => void,
 *   progress?: { clientIdFor?: (base: string) => string | undefined },
 *   pollIntervalMs?: number,
 * }} deps Host dependencies.
 * @returns {Array<Record<string, any>>} raw DSH `ToolDefinition` objects.
 */
export function createAgentTools(deps) {
  const {
    options,
    routePrefix,
    cachedWorkflowList,
    loadWorkflow,
    refreshWorkflowCaches,
    applyWorkflowPreset,
    progress,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  } = deps;
  const timeoutMs = options.requestTimeoutMs;

  const listWorkflowsTool = {
    name: 'comfyui_list_workflows',
    description: 'List saved ComfyUI workflows and check whether the ComfyUI server is online. Shows runnable status, outputKind, reasons if unsupported, and missingAssets.',
    parameters: {
      type: 'object',
      properties: {
        baseUrl: {
          type: 'string',
          description: 'Optional ComfyUI server URL (defaults to the configured plugin baseUrl).',
        },
        refresh: {
          type: 'boolean',
          description: 'Set true to bypass the short workflow cache and re-read from ComfyUI.',
        },
      },
      required: [],
    },
    isConcurrencySafe: true,
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          baseUrl: { type: 'string' },
          online: { type: 'boolean' },
          serverVersion: { type: 'string' },
          workflows: { type: 'array' },
          error: { type: 'string' },
        },
        required: ['ok', 'baseUrl', 'online', 'workflows'],
      },
      render(_args, value) {
        if (!value.online) {
          return [{ type: 'text', text: `ComfyUI offline at ${value.baseUrl}: ${value.error ?? 'connection failed'}` }];
        }
        if (value.workflows.length === 0) {
          return [{
            type: 'text',
            text: `ComfyUI online (${value.baseUrl}, v${value.serverVersion || 'unknown'}). No saved workflows found; comfyui_generate can still run the built-in txt2img workflow by omitting \`workflow\`.`,
          }];
        }
        const lines = value.workflows.map((wf) => {
          const tag = wf.supported ? 'OK' : 'UNSUPPORTED';
          const detail = wf.supported
            ? `${wf.outputKind}, ${wf.nodeCount} nodes`
            : `${wf.outputKind}: ${(wf.reasons ?? []).join('; ') || 'unsupported'}`;
          return `- ${wf.name} [${tag}] (${detail})`;
        });
        return [{
          type: 'text',
          text: `ComfyUI online (${value.baseUrl}, v${value.serverVersion || 'unknown'}). Saved workflows (${value.workflows.length}):\n${lines.join('\n')}`,
        }];
      },
    },
    async execute(rawArgs, exec) {
      const args = rawArgs !== null && typeof rawArgs === 'object' ? /** @type {any} */ (rawArgs) : {};
      const base = resolveToolBase(args.baseUrl, options.defaultBaseUrl);
      try {
        const system = await probeSystem(base, { timeoutMs, signal: exec?.signal });
        if (args.refresh === true) refreshWorkflowCaches(base);
        const workflows = await cachedWorkflowList(base, timeoutMs);
        return {
          ok: true,
          baseUrl: base,
          online: true,
          serverVersion: system.version,
          workflows: workflows.map((wf) => ({
            name: wf.name,
            nodeCount: wf.nodeCount,
            outputKind: wf.outputKind,
            runnable: wf.runnable,
            supported: wf.supported,
            reasons: wf.reasons ?? [],
            missingAssets: wf.missingAssets ?? [],
          })),
        };
      } catch (error) {
        return {
          ok: false,
          baseUrl: base,
          online: false,
          serverVersion: '',
          workflows: [],
          error: messageOf(error),
        };
      }
    },
  };

  const checkModelsTool = {
    name: 'comfyui_check_models',
    description: 'Check installed ComfyUI models (checkpoints, unets, ggufs, samplers, schedulers) and optionally inspect a specific saved workflow for missingAssets, modelKind, and editable parameters.',
    parameters: {
      type: 'object',
      properties: {
        workflow: {
          type: 'string',
          description: 'Optional saved workflow filename (e.g. "simple.json") to inspect for missing assets and default parameters.',
        },
        baseUrl: {
          type: 'string',
          description: 'Optional ComfyUI server URL.',
        },
        refresh: {
          type: 'boolean',
          description: 'Set true to clear cached model/workflow metadata before checking.',
        },
      },
      required: [],
    },
    isConcurrencySafe: true,
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          baseUrl: { type: 'string' },
          models: { type: 'object' },
          workflow: { type: ['object', 'null'] },
          error: { type: 'string' },
        },
        required: ['ok', 'baseUrl', 'models', 'workflow'],
      },
      render(_args, value) {
        if (!value.ok) {
          return [{ type: 'text', text: `Failed to check ComfyUI models at ${value.baseUrl}: ${value.error ?? 'unknown error'}` }];
        }
        const m = value.models ?? {};
        const parts = [
          `ComfyUI models at ${value.baseUrl}:`,
          `- checkpoints (${(m.checkpoints ?? []).length}): ${(m.checkpoints ?? []).join(', ') || '(none)'}`,
        ];
        if ((m.unets ?? []).length > 0) parts.push(`- unets (${m.unets.length}): ${m.unets.join(', ')}`);
        if ((m.ggufs ?? []).length > 0) parts.push(`- ggufs (${m.ggufs.length}): ${m.ggufs.join(', ')}`);
        parts.push(`- samplers: ${(m.samplers ?? []).slice(0, 12).join(', ') || '(none)'}`);
        parts.push(`- schedulers: ${(m.schedulers ?? []).join(', ') || '(none)'}`);
        if (value.workflow !== null && value.workflow !== undefined) {
          const wf = value.workflow;
          parts.push(`\nWorkflow "${wf.name}": supported=${wf.supported}, modelKind=${wf.modelKind}, checkpoint=${wf.checkpoint ?? 'none'}`);
          if ((wf.missingAssets ?? []).length > 0) {
            parts.push(`- missingAssets: ${wf.missingAssets.map((a) => `${a.value} (${a.classType}.${a.input})`).join('; ')}`);
          }
          if ((wf.reasons ?? []).length > 0) {
            parts.push(`- reasons: ${wf.reasons.join('; ')}`);
          }
        }
        return [{ type: 'text', text: parts.join('\n') }];
      },
    },
    async execute(rawArgs, exec) {
      const args = rawArgs !== null && typeof rawArgs === 'object' ? /** @type {any} */ (rawArgs) : {};
      const base = resolveToolBase(args.baseUrl, options.defaultBaseUrl);
      try {
        if (args.refresh === true) refreshWorkflowCaches(base);
        const models = await fetchModels(base, { timeoutMs, signal: exec?.signal });
        let workflowInfo = null;
        if (typeof args.workflow === 'string' && args.workflow.trim() !== '') {
          const name = args.workflow.trim();
          const loaded = await loadWorkflow(base, name, timeoutMs);
          applyWorkflowPreset(name, loaded.converted.prompt, loaded.converted.params);
          const checkpoint = loaded.converted.params?.checkpoint ?? null;
          workflowInfo = {
            name,
            supported: loaded.converted.supported,
            outputKind: loaded.converted.outputKind,
            modelKind: classifyModel(checkpoint),
            checkpoint,
            missingAssets: loaded.converted.missingAssets ?? [],
            reasons: loaded.converted.reasons ?? [],
            warnings: loaded.converted.warnings ?? [],
            params: {
              positive: loaded.converted.params?.positive?.text ?? null,
              negative: loaded.converted.params?.negative?.text ?? null,
              sampler: loaded.converted.params?.sampler ?? null,
              latent: loaded.converted.params?.latent ?? null,
            },
          };
        }
        return { ok: true, baseUrl: base, models, workflow: workflowInfo };
      } catch (error) {
        return {
          ok: false,
          baseUrl: base,
          models: { checkpoints: [], samplers: [], schedulers: [], unets: [], ggufs: [], nf4: [] },
          workflow: null,
          error: messageOf(error),
        };
      }
    },
  };

  const generateTool = {
    name: 'comfyui_generate',
    description: 'Generate an image with ComfyUI using either a saved workflow or the built-in txt2img workflow (when `workflow` is omitted). Supports prompt/sampler/size/seed/checkpoint overrides and optionally waits for the generated images.',
    parameters: {
      type: 'object',
      properties: {
        workflow: {
          type: 'string',
          description: 'Saved workflow filename (e.g. "simple.json"). Omit to use the built-in txt2img workflow.',
        },
        positive: { type: 'string', description: 'Positive prompt text.' },
        negative: { type: 'string', description: 'Negative prompt text.' },
        checkpoint: { type: 'string', description: 'Checkpoint or UNet model filename.' },
        width: { type: 'integer', description: 'Image width in pixels (multiple of 8, e.g. 832 or 1024).' },
        height: { type: 'integer', description: 'Image height in pixels (multiple of 8, e.g. 1216 or 1024).' },
        steps: { type: 'integer', description: 'Sampling steps (e.g. 20).' },
        cfg: { type: 'number', description: 'CFG guidance scale (e.g. 5 or 7).' },
        seed: { type: 'integer', description: 'Random seed (non-negative integer). Omit for random.' },
        batchSize: { type: 'integer', description: 'Number of images per batch (1-4).' },
        sampler: { type: 'string', description: 'Sampler name (e.g. "euler", "dpmpp_2m").' },
        scheduler: { type: 'string', description: 'Scheduler name (e.g. "normal", "karras").' },
        denoise: { type: 'number', description: 'Denoise strength (0.0 to 1.0).' },
        baseUrl: { type: 'string', description: 'Optional ComfyUI server URL.' },
        wait: { type: 'boolean', description: 'Wait for completion and return output images (default true).' },
        waitTimeoutMs: { type: 'integer', description: 'Maximum wait time in milliseconds when wait=true (default 120000).' },
      },
      required: ['positive'],
    },
    isConcurrencySafe: false,
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          status: { type: 'string' },
          kind: { type: 'string' },
          workflow: { type: ['string', 'null'] },
          baseUrl: { type: 'string' },
          promptId: { type: ['string', 'null'] },
          seed: { type: ['number', 'null'] },
          images: { type: 'array' },
          error: { type: 'string' },
        },
        required: ['ok', 'status', 'kind', 'baseUrl', 'images'],
      },
      render(_args, value) {
        if (!value.ok) {
          return [{ type: 'text', text: `ComfyUI generation failed (${value.status}): ${value.error ?? 'unknown error'}` }];
        }
        if (value.status === 'queued') {
          return [{ type: 'text', text: `Queued ComfyUI job ${value.promptId} (${value.kind}${value.workflow ? `: ${value.workflow}` : ''}).` }];
        }
        if (value.status === 'timeout') {
          return [{ type: 'text', text: `ComfyUI job ${value.promptId} is still running after waiting; check the ComfyUI panel or poll again later.` }];
        }
        const imageLines = (value.images ?? []).map((img) => `- ${img.filename}: ${img.viewUrl}`);
        return [{
          type: 'text',
          text: `Generated ${value.images.length} image(s) (promptId: ${value.promptId}, seed: ${value.seed ?? 'unknown'}):\n${imageLines.join('\n')}`,
        }];
      },
    },
    async execute(rawArgs, exec) {
      const args = rawArgs !== null && typeof rawArgs === 'object' ? /** @type {any} */ (rawArgs) : {};
      const base = resolveToolBase(args.baseUrl, options.defaultBaseUrl);
      const workflowName = typeof args.workflow === 'string' && args.workflow.trim() !== '' ? args.workflow.trim() : null;
      const shouldWait = args.wait !== false;
      const waitBudget = clampWaitTimeout(args.waitTimeoutMs);

      const overrides = {};
      for (const key of ['positive', 'negative', 'checkpoint', 'width', 'height', 'steps', 'cfg', 'seed', 'batchSize', 'sampler', 'scheduler', 'denoise']) {
        if (args[key] !== undefined) overrides[key] = args[key];
      }
      if (overrides.seed === undefined) {
        overrides.seed = Math.floor(Math.random() * 4294967295);
      }

      try {
        let submitted;
        let kind;
        let resolvedSeed = typeof overrides.seed === 'number' ? overrides.seed : null;

        if (workflowName === null) {
          kind = 'builtin';
          const models = await fetchModels(base, { timeoutMs, signal: exec?.signal });
          const params = normalizeParams({
            width: 832,
            height: 1216,
            steps: 20,
            cfg: 7,
            batchSize: 1,
            negative: '',
            ...overrides,
            checkpoint: typeof overrides.checkpoint === 'string' && overrides.checkpoint !== '' ? overrides.checkpoint : models.checkpoints[0],
          }, models);
          resolvedSeed = params.seed;
          const graph = buildTxt2ImgGraph(params);
          submitted = await submitGraph(base, graph, {
            timeoutMs: Math.max(timeoutMs, 20000),
            signal: exec?.signal,
            clientId: progress?.clientIdFor?.(base),
          });
        } else {
          kind = 'workflow';
          const loaded = await loadWorkflow(base, workflowName, timeoutMs);
          if (!loaded.converted.supported) {
            return {
              ok: false,
              status: 'unsupported',
              kind,
              workflow: workflowName,
              baseUrl: base,
              promptId: null,
              seed: null,
              images: [],
              error: loaded.converted.reasons.join('; ') || 'workflow is not supported',
            };
          }
          const applied = applyOverrides(loaded.converted, overrides);
          applyWorkflowPreset(workflowName, applied.prompt, loaded.converted.params);
          submitted = await submitGraph(base, applied.prompt, {
            timeoutMs: Math.max(timeoutMs, 20000),
            signal: exec?.signal,
            clientId: progress?.clientIdFor?.(base),
          });
        }

        if (!shouldWait) {
          return {
            ok: true,
            status: 'queued',
            kind,
            workflow: workflowName,
            baseUrl: base,
            promptId: submitted.promptId,
            seed: resolvedSeed,
            images: [],
          };
        }

        const deadline = Date.now() + waitBudget;
        while (Date.now() < deadline) {
          const outcome = await jobStatus(base, submitted.promptId, { timeoutMs, signal: exec?.signal });
          if (outcome.status === 'completed') {
            const images = (outcome.images ?? []).map((img) => ({
              filename: img.filename,
              subfolder: img.subfolder ?? '',
              type: img.type ?? 'output',
              viewUrl: buildViewUrl(routePrefix, base, img),
            }));
            return {
              ok: true,
              status: 'completed',
              kind,
              workflow: workflowName,
              baseUrl: base,
              promptId: submitted.promptId,
              seed: outcome.seed ?? resolvedSeed,
              images,
            };
          }
          if (outcome.status === 'error') {
            return {
              ok: false,
              status: 'error',
              kind,
              workflow: workflowName,
              baseUrl: base,
              promptId: submitted.promptId,
              seed: resolvedSeed,
              images: [],
              error: outcome.error ?? 'ComfyUI reported an execution error',
            };
          }
          await sleep(pollIntervalMs, exec?.signal);
        }

        return {
          ok: true,
          status: 'timeout',
          kind,
          workflow: workflowName,
          baseUrl: base,
          promptId: submitted.promptId,
          seed: resolvedSeed,
          images: [],
        };
      } catch (error) {
        return {
          ok: false,
          status: 'error',
          kind: workflowName === null ? 'builtin' : 'workflow',
          workflow: workflowName,
          baseUrl: base,
          promptId: null,
          seed: null,
          images: [],
          error: messageOf(error),
        };
      }
    },
  };

  return [listWorkflowsTool, checkModelsTool, generateTool];
}
