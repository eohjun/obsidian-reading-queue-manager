const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');

function load(entry, obsidian = {}) {
  const { outputFiles } = buildSync({
    entryPoints: [entry], bundle: true, write: false,
    platform: 'node', format: 'cjs', external: ['obsidian'],
  });
  const mod = { exports: {} };
  const resolve = id => id === 'obsidian' ? obsidian : require(id);
  new Function('module', 'require', outputFiles[0].text)(mod, resolve);
  return mod.exports;
}

function pluginWithData(initial, requestUrl) {
  const { default: Plugin } = load('src/main.ts', {
    Plugin: class {}, Modal: class {}, PluginSettingTab: class {}, ItemView: class {}, requestUrl,
  });
  const plugin = new Plugin();
  let data = initial;
  plugin.loadData = async () => structuredClone(data);
  plugin.saveData = async next => { data = structuredClone(next); };
  return plugin;
}

test('model migration and edits preserve the queue and valid feature choices', async () => {
  const items = [{ id: 'fixture' }];
  const plugin = pluginWithData({ items, version: 'v', ai: {
    models: { gemini: 'gemini-3.1-flash-lite-preview' },
    featureModels: {
      'url-analysis': { provider: 'gemini', model: 'gemini-3.1-flash-lite-preview' },
      'tag-suggestion': { provider: 'openai', model: 'gpt-5.4-mini' },
    },
  } });
  await plugin.loadSettings();
  assert.deepEqual((await plugin.loadData()).items, items);
  const ai = plugin.settings.ai;
  assert.equal(ai.models.gemini, 'gemini-3.1-flash-lite');
  assert.equal(ai.featureModels['url-analysis'].model, ai.models.gemini);
  assert.equal(ai.featureModels['tag-suggestion'].model, 'gpt-5.4-mini');
  await plugin.saveSettings();
  assert.deepEqual((await plugin.loadData()).items, items);
  assert.equal((await plugin.loadData()).version, 'v');
});

test('ordinary settings edits and queue writes do not overwrite one another', async () => {
  const plugin = pluginWithData({ items: [], version: 'v' });
  await plugin.loadSettings();
  plugin.settings.staleDaysThreshold = 15;
  const { ObsidianReadingQueueRepository } = load('src/core/adapters/obsidian/reading-queue-repository.ts');
  const { ReadingItem } = load('src/core/domain/entities/reading-item.ts');
  const repository = new ObsidianReadingQueueRepository(plugin);
  await repository.load();
  const item = ReadingItem.create({ title: 'new', priority: 'medium', source: 'manual', tags: [] });
  await Promise.all([repository.save(item), plugin.saveSettings()]);
  const data = await plugin.loadData();
  assert.equal(data.items[0].id, item.id);
  assert.equal(data.staleDaysThreshold, 15);
});

test('price tag suggestions with the actual request model and reported usage', async () => {
  const { AIService } = load('src/core/application/services/ai-service.ts');
  const { OpenAIProvider } = load('src/core/adapters/llm/openai-provider.ts', {
    requestUrl: async () => ({ json: {
      choices: [{ message: { content: '["tag"]' } }],
      usage: { prompt_tokens: 90, completion_tokens: 10, total_tokens: 100 },
    } }),
  });
  const { CostTracker } = load('src/core/application/services/cost-tracker.ts');
  const { SuggestTagsUseCase } = load('src/core/application/use-cases/suggest-tags.ts');
  const ai = new AIService({ models: { openai: 'gpt-5.4-mini' }, provider: 'openai', apiKeys: { openai: 'fixture' } });
  ai.registerProvider(new OpenAIProvider());
  const tracker = new CostTracker();
  const useCase = new SuggestTagsUseCase({}, tracker);
  useCase.aiService = ai;
  const result = await useCase.execute({ content: 'fixture', vaultTags: [] });
  assert.equal(result.success, true);
  const expected = (90 * 0.75 + 10 * 4.50) / 1e6;
  assert.ok(Math.abs(tracker.getCurrentSpend() - expected) < 1e-12);
  assert.ok(Math.abs(ai.estimateCost(90, 10) - expected) < 1e-12);
});

test('retain rate limit errors from the request boundary', async () => {
  const { OpenAIProvider } = load('src/core/adapters/llm/openai-provider.ts', {
    requestUrl: async () => { throw new Error('HTTP 429'); },
  });
  const response = await new OpenAIProvider().generateText([], 'fixture');
  assert.equal(response.errorCode, 'RATE_LIMIT');
});
