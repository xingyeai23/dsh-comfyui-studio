import assert from 'node:assert/strict';
import test from 'node:test';
import { apply, __testing } from '../lib/host.js';
import { COMFYUI_SKILL, createAgentTools } from '../lib/agent.js';
import { clearModelCache } from '../lib/comfy.js';
import { clearObjectInfoCache } from '../lib/studio-upstream.js';
import { startFakeComfy } from './fake-comfy.mjs';

function buildTools(baseUrl) {
  return createAgentTools({
    options: {
      defaultBaseUrl: baseUrl,
      requestTimeoutMs: 5000,
    },
    routePrefix: __testing.ROUTE_PREFIX,
    cachedWorkflowList: __testing.cachedWorkflowList,
    loadWorkflow: __testing.loadWorkflow,
    refreshWorkflowCaches: __testing.refreshWorkflowCaches,
    applyWorkflowPreset: __testing.applyWorkflowPreset,
    pollIntervalMs: 20,
  });
}

test('apply registers webServer routes, 3 agent tools, and the companion skill with cleanup', () => {
  const routes = new Map();
  const tools = new Map();
  const skills = new Map();
  const disposers = [];

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    inject(names, factory) {
      const scoped = {
        effect(cb) {
          const cleanup = cb();
          if (typeof cleanup === 'function') disposers.push(cleanup);
        },
      };
      if (names.includes('webServer')) {
        scoped.webServer = {
          register(route) {
            routes.set(route.path, route);
            return () => routes.delete(route.path);
          },
        };
      }
      if (names.includes('tools')) {
        scoped.tools = {
          register(def) {
            tools.set(def.name, def);
            return () => tools.delete(def.name);
          },
        };
      }
      if (names.includes('skills')) {
        scoped.skills = {
          register(skill) {
            skills.set(skill.name, skill);
            return () => skills.delete(skill.name);
          },
        };
      }
      factory(scoped);
    },
    effect(cb) {
      const cleanup = cb();
      if (typeof cleanup === 'function') disposers.push(cleanup);
    },
  };

  apply(ctx, { baseUrl: 'http://127.0.0.1:8188' });
  assert.equal(routes.size, 1);
  assert.deepEqual([...tools.keys()].sort(), [
    'comfyui_check_models',
    'comfyui_generate',
    'comfyui_list_workflows',
  ]);
  assert.ok(skills.has(COMFYUI_SKILL.name));

  for (const dispose of disposers) dispose();
  assert.equal(routes.size, 0);
  assert.equal(tools.size, 0);
  assert.equal(skills.size, 0);
});

test('comfyui_list_workflows lists saved workflows and handles offline server', async () => {
  const fake = await startFakeComfy();
  clearModelCache();
  clearObjectInfoCache();
  const [listTool] = buildTools(fake.url);
  try {
    const res = await listTool.execute({});
    assert.equal(res.ok, true);
    assert.equal(res.online, true);
    assert.equal(res.workflows.length, 3);
    const simple = res.workflows.find((w) => w.name === 'simple.json');
    const video = res.workflows.find((w) => w.name === 'video.json');
    assert.equal(simple.supported, true);
    assert.equal(video.supported, false);

    const rendered = listTool.output.render({}, res);
    assert.match(rendered[0].text, /simple\.json \[OK\]/);
    assert.match(rendered[0].text, /video\.json \[UNSUPPORTED\]/);
  } finally {
    await fake.close();
  }

  const offlineRes = await listTool.execute({});
  assert.equal(offlineRes.ok, false);
  assert.equal(offlineRes.online, false);
  assert.match(listTool.output.render({}, offlineRes)[0].text, /offline/i);
});

test('comfyui_check_models returns server models and workflow inspection', async () => {
  const fake = await startFakeComfy();
  clearModelCache();
  clearObjectInfoCache();
  const [, checkTool] = buildTools(fake.url);
  try {
    const res = await checkTool.execute({ workflow: 'anima.json' });
    assert.equal(res.ok, true);
    assert.deepEqual(res.models.checkpoints, ['test-model.safetensors', 'anima_baseV10.safetensors']);
    assert.equal(res.workflow.name, 'anima.json');
    assert.equal(res.workflow.supported, true);
    assert.equal(res.workflow.modelKind, 'tags');
    assert.equal(res.workflow.checkpoint, 'anima_baseV10.safetensors');

    const rendered = checkTool.output.render({ workflow: 'anima.json' }, res);
    assert.match(rendered[0].text, /checkpoints \(2\)/);
    assert.match(rendered[0].text, /Workflow "anima\.json"/);
  } finally {
    await fake.close();
  }
});

test('comfyui_generate supports queued mode, wait-for-completion, builtin txt2img, and unsupported rejection', async () => {
  const fake = await startFakeComfy();
  clearModelCache();
  clearObjectInfoCache();
  const [, , generateTool] = buildTools(fake.url);
  try {
    // 1. Queued mode (wait: false)
    const queued = await generateTool.execute({
      workflow: 'simple.json',
      positive: 'a red cat',
      steps: 8,
      width: 512,
      height: 512,
      wait: false,
    });
    assert.equal(queued.ok, true);
    assert.equal(queued.status, 'queued');
    assert.equal(queued.kind, 'workflow');
    assert.ok(queued.promptId);

    // 2. Wait-for-completion (default wait: true)
    setTimeout(() => {
      const lastId = `prompt-${fake.state.submitted.length}`;
      fake.complete(lastId, [{ filename: 'agent-out.png', subfolder: '', type: 'output' }]);
    }, 30);
    const completed = await generateTool.execute({
      workflow: 'simple.json',
      positive: 'a blue bird',
      steps: 6,
      width: 512,
      height: 512,
      seed: 42,
      waitTimeoutMs: 5000,
    });
    assert.equal(completed.ok, true);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.images.length, 1);
    assert.equal(completed.images[0].filename, 'agent-out.png');
    assert.match(completed.images[0].viewUrl, /^\/comfyui-panel\/view\?/);
    assert.match(generateTool.output.render({}, completed)[0].text, /agent-out\.png/);

    // 3. Built-in txt2img (no workflow)
    setTimeout(() => {
      const lastId = `prompt-${fake.state.submitted.length}`;
      fake.complete(lastId, [{ filename: 'builtin-out.png', subfolder: '', type: 'output' }]);
    }, 30);
    const builtin = await generateTool.execute({
      positive: 'sunlit forest',
      width: 512,
      height: 512,
      steps: 6,
      waitTimeoutMs: 5000,
    });
    assert.equal(builtin.ok, true);
    assert.equal(builtin.kind, 'builtin');
    assert.equal(builtin.status, 'completed');
    assert.equal(builtin.images[0].filename, 'builtin-out.png');

    // 4. Unsupported workflow
    const unsupported = await generateTool.execute({ workflow: 'video.json', positive: 'test' });
    assert.equal(unsupported.ok, false);
    assert.equal(unsupported.status, 'unsupported');

    // 5. Aborted signal
    const controller = new AbortController();
    controller.abort();
    const aborted = await generateTool.execute({ positive: 'test' }, { signal: controller.signal });
    assert.equal(aborted.ok, false);
  } finally {
    await fake.close();
  }
});
