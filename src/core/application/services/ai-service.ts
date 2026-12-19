/**
 * AIService
 * Unified interface for LLM providers
 */

import type {
  ILLMProvider,
  AIProviderType,
  AIMessage,
  AIRequestOptions,
  AIProviderResponse,
  AISettings,
  FeatureType,
  FeatureModelSettings,
} from '../../domain/interfaces/llm-provider';
import { BudgetExceededError } from '../../domain/errors/ai-errors';
import { calculateCost, getModelConfig, migrateModelId } from 'obsidian-llm-shared';
import { CostTracker } from './cost-tracker';

export class AIService {
  private providers: Map<AIProviderType, ILLMProvider> = new Map();
  private settings: AISettings;

  constructor(settings: AISettings, private tracker = new CostTracker(settings.budgetLimit)) {
    this.settings = settings;
  }

  /**
   * Register a provider
   */
  registerProvider(provider: ILLMProvider): void {
    this.providers.set(provider.id, provider);
  }

  /**
   * Update settings
   */
  updateSettings(settings: AISettings): void {
    this.settings = settings;
  }

  /**
   * Get current provider
   */
  getCurrentProvider(): ILLMProvider | undefined {
    return this.providers.get(this.settings.provider);
  }

  /**
   * Get current API key
   */
  getCurrentApiKey(): string | undefined {
    return this.settings.apiKeys[this.settings.provider];
  }

  /**
   * Get current model
   */
  getCurrentModel(): string {
    return this.settings.models[this.settings.provider];
  }

  /**
   * Test current API key
   */
  async testCurrentApiKey(): Promise<boolean> {
    const provider = this.getCurrentProvider();
    const apiKey = this.getCurrentApiKey();
    if (!provider || !apiKey) return false;
    return provider.testApiKey(apiKey);
  }

  /**
   * Generate text completion
   */
  async generateText(
    messages: AIMessage[],
    options?: AIRequestOptions,
    currentSpend?: number
  ): Promise<AIProviderResponse> {
    return this.request(this.defaultSelection(), messages, options, currentSpend);
  }

  private defaultSelection(): FeatureModelSettings {
    return {
      provider: this.settings.provider,
      model: this.getCurrentModel(),
      reasoningEffort: this.settings.provider === 'grok' ? this.settings.grokReasoningEffort : undefined,
    };
  }

  private async request(
    selection: FeatureModelSettings, messages: AIMessage[], options?: AIRequestOptions,
    currentSpend?: number, feature?: FeatureType
  ): Promise<AIProviderResponse> {
    const { provider: type } = selection;
    const provider = this.providers.get(type);
    const apiKey = this.settings.apiKeys[type];
    if (!provider) return { success: false, content: '', error: `Provider ${type} not available` };
    if (!apiKey) return { success: false, content: '', error: `No API key configured for ${type}` };

    const model = options?.model || selection.model;
    const limit = this.settings.budgetLimit;
    if (limit) {
      const spend = Math.max(currentSpend ?? 0, this.tracker.getCurrentMonthSpend());
      if (spend >= limit) throw new BudgetExceededError('Budget limit exceeded', spend, limit);
      if (!getModelConfig(migrateModelId(type, model))) {
        return { success: false, content: '', error: 'Unknown model price. Choose a priced model or disable the budget.' };
      }
    }
    const response = await provider.generateText(messages, apiKey, {
      ...options,
      model,
      reasoningEffort: options?.reasoningEffort ?? (model === selection.model ? selection.reasoningEffort : undefined),
    });
    await this.tracker.trackResponse({ provider: type, model }, feature, response);
    return response;
  }

  /**
   * Simple generation helper
   */
  async simpleGenerate(
    userPrompt: string,
    systemPrompt?: string,
    options?: AIRequestOptions,
    currentSpend?: number
  ): Promise<AIProviderResponse> {
    const messages: AIMessage[] = [];
    if (systemPrompt) {
      messages.push({ role: 'system', content: systemPrompt });
    }
    messages.push({ role: 'user', content: userPrompt });
    return this.generateText(messages, options, currentSpend);
  }

  /**
   * Estimate cost for a response
   */
  estimateCost(inputTokens: number, outputTokens: number): number | undefined {
    const model = migrateModelId(this.settings.provider, this.getCurrentModel());
    return getModelConfig(model) ? calculateCost(model, inputTokens, outputTokens) : undefined;
  }

  /**
   * Get feature-specific provider and model
   */
  getFeatureConfig(feature: FeatureType): FeatureModelSettings {
    return this.settings.featureModels?.[feature] ?? this.defaultSelection();
  }

  /**
   * Generate text for a specific feature using its configured model
   */
  async generateForFeature(
    feature: FeatureType,
    messages: AIMessage[],
    options?: AIRequestOptions,
    currentSpend?: number
  ): Promise<AIProviderResponse> {
    return this.request(this.getFeatureConfig(feature), messages, options, currentSpend, feature);
  }

  /**
   * Simple generation helper for a specific feature
   */
  async simpleGenerateForFeature(
    feature: FeatureType,
    userPrompt: string,
    systemPrompt?: string,
    options?: AIRequestOptions,
    currentSpend?: number
  ): Promise<AIProviderResponse> {
    const messages: AIMessage[] = [];
    if (systemPrompt) {
      messages.push({ role: 'system', content: systemPrompt });
    }
    messages.push({ role: 'user', content: userPrompt });
    return this.generateForFeature(feature, messages, options, currentSpend);
  }

  /**
   * Get all registered providers
   */
  getAvailableProviders(): AIProviderType[] {
    return Array.from(this.providers.keys());
  }

  /**
   * Check if a provider is configured (has API key)
   */
  isProviderConfigured(provider: AIProviderType): boolean {
    return !!this.settings.apiKeys[provider];
  }
}

// Singleton management
let aiServiceInstance: AIService | null = null;

export function initializeAIService(settings: AISettings, tracker: CostTracker): AIService {
  aiServiceInstance = new AIService(settings, tracker);
  return aiServiceInstance;
}

export function getAIService(): AIService | null {
  return aiServiceInstance;
}

export function updateAIServiceSettings(settings: AISettings): void {
  if (aiServiceInstance) {
    aiServiceInstance.updateSettings(settings);
  }
}

export function resetAIService(): void {
  aiServiceInstance = null;
}
