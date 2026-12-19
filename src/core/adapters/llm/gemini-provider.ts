/**
 * Gemini Provider — 공유 빌더/파서 사용
 */

import { BaseProvider } from './base-provider';
import type {
  AIProviderType,
  AIMessage,
  AIRequestOptions,
  AIProviderResponse,
} from '../../domain/interfaces/llm-provider';
import { buildGeminiBody, parseGeminiResponse, getGeminiGenerateUrl, getGeminiHeaders } from 'obsidian-llm-shared';

export class GeminiProvider extends BaseProvider {
  readonly id: AIProviderType = 'gemini';
  readonly name = 'Google Gemini';

  async testApiKey(apiKey: string): Promise<boolean> {
    try {
      const json = await this.makeRequest<{ models?: unknown[] }>({
        url: `${this.config.endpoint}/models`,
        headers: getGeminiHeaders(apiKey),
        method: 'GET',
      });
      return Array.isArray(json?.models);
    } catch {
      return false;
    }
  }

  async generateText(
    messages: AIMessage[],
    apiKey: string,
    options?: AIRequestOptions
  ): Promise<AIProviderResponse> {
    try {
      const model = options?.model || this.config.defaultModel;
      const body = buildGeminiBody(messages, model, {
        maxTokens: options?.maxTokens,
        temperature: options?.temperature,
      });

      const url = getGeminiGenerateUrl(model);

      const json = await this.makeRequest<Record<string, unknown>>({
        url,
        method: 'POST',
        headers: getGeminiHeaders(apiKey),
        body: JSON.stringify(body),
      });

      const result = parseGeminiResponse(json);
      if (!result.success) {
        return { success: false, content: '', error: result.error, errorCode: 'API_ERROR', usage: result.usage, tokensUsed: result.usage.totalTokens };
      }

      return {
        success: true,
        content: result.text,
        tokensUsed: result.usage.totalTokens,
        usage: result.usage,
      };
    } catch (error) {
      return this.handleError(error);
    }
  }
}
