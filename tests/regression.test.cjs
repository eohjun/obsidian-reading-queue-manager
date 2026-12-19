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
  assert.equal(ai.models.gemini, 'gemini-3.5-flash-lite');
  assert.equal(ai.featureModels['url-analysis'].model, ai.models.gemini);
  assert.equal(ai.featureModels['tag-suggestion'].model, 'gpt-6.1-terra');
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
  const tracker = new CostTracker();
  const ai = new AIService({ models: { openai: 'gpt-5.4-mini' }, provider: 'openai', apiKeys: { openai: 'fixture' } }, tracker);
  ai.registerProvider(new OpenAIProvider());
  const useCase = new SuggestTagsUseCase({});
  useCase.aiService = ai;
  const result = await useCase.execute({ content: 'fixture', vaultTags: [] });
  assert.equal(result.success, true);
  const expected = (90 * 1 + 10 * 5) / 1e6;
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

test('feature and default Grok selections survive restart and share refused usage with the monthly budget', async () => {
  const legacy = 'grok-4-1-fast-non-reasoning';
  const requests = [];
  const requestUrl = async req => {
    requests.push(req);
    return { json: {
      choices: [{ finish_reason: 'length', message: { content: 'partial' } }],
      usage: { prompt_tokens: 200000, completion_tokens: 1, completion_tokens_details: { reasoning_tokens: 9 } },
    } };
  };
  let data = { items: [{ id: 'keep' }], ai: {
    provider: 'grok', apiKeys: { grok: 'fixture' }, budgetLimit: 1,
    models: { grok: legacy, openai: 'custom' },
    featureModels: {
      'url-analysis': { provider: 'grok', model: legacy },
      'tag-suggestion': { provider: 'openai', model: 'custom-tag' },
    },
  } };
  for (let i = 0; i < 3; i++) {
    const plugin = pluginWithData(data, requestUrl);
    await plugin.loadSettings();
    plugin.initializeAIServices();
    const service = plugin.getAIService();
    if (i === 0) {
      await plugin.saveSettings();
    } else if (i === 1) {
      for (const result of [await service.simpleGenerate('test'), await service.simpleGenerateForFeature('url-analysis', 'test')]) {
        assert.equal(result.success, false);
        assert.equal(result.content, '');
        assert.equal(result.usage.outputTokens, 10);
      }
    } else {
      await assert.rejects(service.simpleGenerateForFeature('url-analysis', 'test'), /Budget limit/);
      assert.equal(plugin.costTracker.getCurrentMonthSpend(), 1.0001);
    }
    data = await plugin.loadData();
    assert.equal(data.items[0].id, 'keep');
    assert.equal(data.ai.models.openai, 'custom');
    assert.equal(data.ai.featureModels['tag-suggestion'].model, 'custom-tag');
    assert.equal(data.ai.models.grok, 'grok-4.3');
    assert.equal(data.ai.featureModels['url-analysis'].reasoningEffort, 'none');
  }
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.url, 'https://api.grok.com/v1/chat/completions');
    assert.equal(JSON.parse(request.body).reasoning_effort, 'none');
  }
});

test('custom model remains selectable and unknown cost is not reported as free', async () => {
  const plugin = pluginWithData({ ai: { provider: 'gemini', apiKeys: { gemini: 'fixture' },
    models: { gemini: 'my/custom' }, budgetLimit: 0 } }, async req => {
    assert.equal(req.headers['x-goog-api-key'], 'fixture');
    assert.doesNotMatch(req.url, /fixture/);
    return { json: { models: [], candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5 } } };
  });
  await plugin.loadSettings();
  plugin.initializeAIServices();
  const ai = plugin.getAIService();
  assert.equal(await ai.testCurrentApiKey(), true);
  assert.equal((await ai.simpleGenerate('test')).content, 'ok');
  assert.equal(ai.estimateCost(20, 5), undefined);
  assert.equal(plugin.costTracker.hasUnpricedUsage(), true);
  await plugin.saveSettings();
  assert.equal((await plugin.loadData()).ai.budgetLimit, 0);
});

test('Grok defaults to no reasoning without changing explicit choices on restart', async () => {
  const { getDefaultModelForFeature } = load('src/core/domain/constants/model-configs.ts');
  const { buildGrokBody } = await import('obsidian-llm-shared');
  const features = ['url-analysis', 'tag-suggestion'];
  for (const feature of features) {
    const body = buildGrokBody([], getDefaultModelForFeature(feature, 'grok'), {});
    assert.equal(body.model, 'grok-4.3');
    assert.equal(body.reasoning_effort, 'none');
  }
  for (const [models, effort] of [
    [undefined, 'none'], [{ grok: ' ' }, 'none'],
    [{ grok: 'grok-4.3' }, undefined], [{ grok: 'grok-4-1-fast' }, undefined],
  ]) {
    const requests = [];
    const plugin = pluginWithData({ ai: { provider: 'grok', apiKeys: { grok: 'fixture' }, models } }, async req => {
      requests.push(JSON.parse(req.body));
      return { json: { choices: [{ message: { content: 'ok' } }] } };
    });
    await plugin.loadSettings();
    await plugin.saveSettings();
    await plugin.loadSettings();
    plugin.initializeAIServices();
    for (const feature of features) {
      const result = await plugin.getAIService().simpleGenerateForFeature(feature, 'test');
      assert.equal(result.success, true);
      const body = requests.pop();
      assert.equal(body.model, 'grok-4.3');
      assert.equal(body.reasoning_effort, effort);
    }
  }
});

test('insights use the global choice unless a feature model was saved', async () => {
  const { getDefaultModelForFeature } = load('src/core/domain/constants/model-configs.ts');
  const feature = 'insight-extraction';
  for (const [provider, previous, successor] of [
    ['claude', 'claude-sonnet-4-6', 'claude-sonnet-5-5'],
    ['openai', 'gpt-5.4-mini', 'gpt-6.1-terra'],
  ]) {
    assert.equal(getDefaultModelForFeature(feature, provider), successor);
    for (const [model, expected] of [[undefined, 'custom-global'], [previous, successor], ['custom-feature', 'custom-feature']]) {
      const requests = [];
      const plugin = pluginWithData({ ai: {
        provider, apiKeys: { [provider]: 'fixture' }, models: { [provider]: 'custom-global' },
        budgetLimit: 0, featureModels: model ? { [feature]: { provider, model } } : {},
      } }, async req => {
        requests.push(JSON.parse(req.body).model);
        return { json: { content: [{ type: 'text', text: 'ok' }], choices: [{ message: { content: 'ok' } }] } };
      });
      await plugin.loadSettings();
      plugin.initializeAIServices();
      assert.equal((await plugin.getAIService().simpleGenerateForFeature(feature, 'test')).success, true);
      assert.deepEqual(requests, [expected]);
    }
  }
});
