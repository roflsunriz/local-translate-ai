/**
 * Translation Service - Handles API communication with llama.cpp server
 */

import { normalizePageTranslationConcurrency } from "@/types/settings";

import type {
  ApiType,
  TranslationProfile,
  SupportedLanguage,
} from "@/types/settings";
import type { TranslationResult } from "@/types/translation";
import type {
  AnthropicMessageRequest,
  AnthropicMessageResponse,
  AnthropicStreamChunk,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatCompletionChunk,
} from "@/types/api";
import {
  sanitizeTranslationResult,
  sanitizeAccumulatedResult,
} from "@/utils/sanitize";

export interface RetryConfig {
  maxRetries: number;
  retryInterval: number;
}

const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  retryInterval: 1000,
};

const ANTHROPIC_VERSION = "2023-06-01";
const ANTHROPIC_MIN_MAX_TOKENS = 1024;
const ANTHROPIC_MAX_TOKENS = 4096;

// Codes supported by PLaMo 3 for the languages exposed by the extension.
// Chinese selects Simplified Chinese; Portuguese is not in the model's published list.
const PLAMO3_LANGUAGE_CODES: Partial<Record<SupportedLanguage, string>> = {
  Japanese: "ja",
  English: "en",
  Chinese: "zh-hans",
  Korean: "ko",
  Spanish: "es",
  Russian: "ru",
  Hindi: "hi",
  Arabic: "ar",
  French: "fr",
  Bengali: "bn",
  Indonesian: "id",
};

const LANGUAGE_NAMES_ZH: Record<SupportedLanguage, string> = {
  auto: "自动检测",
  Japanese: "日语",
  English: "英语",
  Chinese: "中文",
  Korean: "韩语",
  Spanish: "西班牙语",
  Portuguese: "葡萄牙语",
  Russian: "俄语",
  Hindi: "印地语",
  Arabic: "阿拉伯语",
  French: "法语",
  Bengali: "孟加拉语",
  Indonesian: "印尼语",
};

export class Plamo3LanguageError extends Error {
  constructor() {
    super(
      "PLaMo 3 Translate does not support the selected language. Choose a supported language or another model.",
    );
    this.name = "Plamo3LanguageError";
  }
}

type PromptTemplateVariable =
  | "source_language"
  | "target_language"
  | "source_language_zh"
  | "target_language_zh"
  | "input_text"
  | "output_text";

type PromptTemplateVariables = Record<PromptTemplateVariable, string>;

/**
 * Safety limits for streaming translation to prevent infinite loops
 */
const STREAMING_SAFETY_LIMITS = {
  /** Maximum output length as a multiplier of input length */
  maxOutputLengthMultiplier: 10,
  /** Minimum maximum output length (for very short inputs) */
  minMaxOutputLength: 1000,
  /** Maximum number of consecutive repeated patterns to detect loops */
  maxConsecutiveRepeats: 5,
  /** Minimum pattern length to consider for repetition detection */
  minPatternLength: 10,
  /** Maximum time (ms) without receiving new content before aborting */
  contentTimeoutMs: 30000,
};

/**
 * Error thrown when streaming loop is detected
 */
export class StreamingLoopError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StreamingLoopError";
  }
}

export class TranslationService {
  private lastResult: string = "";
  private retryConfig: RetryConfig = DEFAULT_RETRY_CONFIG;

  setRetryConfig(config: Partial<RetryConfig>): void {
    this.retryConfig = { ...this.retryConfig, ...config };
  }

  async translate(
    text: string,
    sourceLanguage: SupportedLanguage,
    targetLanguage: SupportedLanguage,
    profile: TranslationProfile,
    signal?: AbortSignal,
  ): Promise<TranslationResult> {
    const startTime = Date.now();

    const prompt = this.buildPrompt(
      text,
      sourceLanguage,
      targetLanguage,
      profile,
    );
    const request = this.buildRequestPayload(
      prompt,
      text,
      sourceLanguage,
      targetLanguage,
      profile,
      false,
    );

    // Execute with retry
    const response = await this.executeWithRetry(
      () =>
        this.fetchWithTimeout(
          profile.apiEndpoint,
          {
            method: "POST",
            headers: this.buildHeaders(profile),
            body: JSON.stringify(request),
            signal: signal ?? null,
          },
          profile.timeout * 1000,
        ),
      signal,
    );

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`API error: ${response.status} - ${errorText}`);
    }

    const rawTranslatedText =
      profile.apiType === "anthropic"
        ? this.extractAnthropicContent(
            (await response.json()) as AnthropicMessageResponse,
          )
        : this.extractOpenAIContent(
            (await response.json()) as ChatCompletionResponse,
          );

    // Sanitize the translation result to remove any chat template tokens
    const translatedText = sanitizeTranslationResult(rawTranslatedText);

    this.lastResult = translatedText;

    return {
      id: crypto.randomUUID(),
      requestId: "",
      translatedText,
      sourceText: text,
      sourceLanguage,
      targetLanguage,
      timestamp: Date.now(),
      duration: Date.now() - startTime,
      fromCache: false,
    };
  }

  async translateStreaming(
    text: string,
    sourceLanguage: SupportedLanguage,
    targetLanguage: SupportedLanguage,
    profile: TranslationProfile,
    signal: AbortSignal,
    onChunk: (chunk: string, accumulated: string) => void,
  ): Promise<void> {
    const prompt = this.buildPrompt(
      text,
      sourceLanguage,
      targetLanguage,
      profile,
    );
    const request = this.buildRequestPayload(
      prompt,
      text,
      sourceLanguage,
      targetLanguage,
      profile,
      true,
    );

    // Execute with retry
    const response = await this.executeWithRetry(
      () =>
        this.fetchWithTimeout(
          profile.apiEndpoint,
          {
            method: "POST",
            headers: this.buildHeaders(profile),
            body: JSON.stringify(request),
            signal,
          },
          profile.timeout * 1000,
        ),
      signal,
    );

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`API error: ${response.status} - ${errorText}`);
    }

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error("Response body is not readable");
    }

    const decoder = new TextDecoder();
    let accumulated = "";
    let pendingLine = "";

    // Safety limits
    const maxOutputLength = Math.max(
      text.length * STREAMING_SAFETY_LIMITS.maxOutputLengthMultiplier,
      STREAMING_SAFETY_LIMITS.minMaxOutputLength,
    );
    let lastContentTime = Date.now();
    let lastChunks: string[] = [];

    try {
      while (true) {
        // Check for content timeout
        if (
          Date.now() - lastContentTime >
          STREAMING_SAFETY_LIMITS.contentTimeoutMs
        ) {
          console.warn("Streaming translation timeout: no content received");
          break;
        }

        const { done, value } = await reader.read();
        pendingLine += done
          ? `${decoder.decode()}\n`
          : decoder.decode(value, { stream: true });
        const lines = pendingLine.split("\n");
        pendingLine = lines.pop() ?? "";

        for (const line of lines) {
          if (line.startsWith("data:")) {
            const data = line.slice(5).replace(/^ /, "").trimEnd();
            if (data === "[DONE]" && profile.apiType !== "anthropic") {
              continue;
            }

            try {
              const parsed = JSON.parse(data) as
                ChatCompletionChunk | AnthropicStreamChunk;
              const content = this.extractStreamContent(
                parsed,
                profile.apiType,
              );
              if (content) {
                // Update last content time
                lastContentTime = Date.now();

                // Check for maximum output length
                if (accumulated.length + content.length > maxOutputLength) {
                  console.warn(
                    `Streaming translation exceeded max length (${maxOutputLength}), truncating`,
                  );
                  // Add truncated content and stop
                  const remaining = maxOutputLength - accumulated.length;
                  if (remaining > 0) {
                    accumulated += content.slice(0, remaining);
                    onChunk(content.slice(0, remaining), accumulated);
                  }
                  throw new StreamingLoopError(
                    `Output exceeded maximum length of ${maxOutputLength} characters`,
                  );
                }

                // Check for repetition loop
                if (
                  this.detectRepetitionLoop(content, lastChunks, accumulated)
                ) {
                  console.warn("Streaming translation loop detected, stopping");
                  throw new StreamingLoopError(
                    "Repetition loop detected in translation output",
                  );
                }

                // Track recent chunks for loop detection
                lastChunks.push(content);
                if (
                  lastChunks.length >
                  STREAMING_SAFETY_LIMITS.maxConsecutiveRepeats * 2
                ) {
                  lastChunks = lastChunks.slice(
                    -STREAMING_SAFETY_LIMITS.maxConsecutiveRepeats * 2,
                  );
                }

                accumulated += content;
                onChunk(content, accumulated);
              }
            } catch (e) {
              // Re-throw StreamingLoopError
              if (e instanceof StreamingLoopError) {
                throw e;
              }
              // Ignore parsing errors for incomplete JSON
            }
          }
        }
        if (done) {
          break;
        }
      }
    } catch (e) {
      // Handle StreamingLoopError gracefully - we still have partial results
      if (e instanceof StreamingLoopError) {
        console.warn("Streaming stopped due to safety limit:", e.message);
        // Continue with the accumulated result so far
      } else {
        throw e;
      }
    } finally {
      reader.releaseLock();
    }

    // Sanitize the final accumulated result
    this.lastResult = sanitizeAccumulatedResult(accumulated);
  }

  /**
   * Detect repetition loops in streaming output
   */
  private detectRepetitionLoop(
    newContent: string,
    recentChunks: string[],
    accumulated: string,
  ): boolean {
    // Method 1: Check if the same chunk is repeated consecutively
    if (recentChunks.length >= STREAMING_SAFETY_LIMITS.maxConsecutiveRepeats) {
      const lastN = recentChunks.slice(
        -STREAMING_SAFETY_LIMITS.maxConsecutiveRepeats,
      );
      if (
        lastN.every((chunk) => chunk === newContent) &&
        newContent.length > 0
      ) {
        return true;
      }
    }

    // Method 2: Check for repeating patterns in accumulated text
    if (accumulated.length >= STREAMING_SAFETY_LIMITS.minPatternLength * 3) {
      const tail = accumulated.slice(
        -STREAMING_SAFETY_LIMITS.minPatternLength * 3,
      );
      // Check if the tail consists of repeating patterns
      for (
        let patternLen = STREAMING_SAFETY_LIMITS.minPatternLength;
        patternLen <= tail.length / 3;
        patternLen++
      ) {
        const pattern = tail.slice(-patternLen);
        const prevPattern1 = tail.slice(-patternLen * 2, -patternLen);
        const prevPattern2 = tail.slice(-patternLen * 3, -patternLen * 2);

        if (pattern === prevPattern1 && pattern === prevPattern2) {
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Translate multiple texts in batch (for page translation)
   */
  async translateBatch(
    texts: string[],
    sourceLanguage: SupportedLanguage,
    targetLanguage: SupportedLanguage,
    profile: TranslationProfile,
    signal: AbortSignal,
    onProgress: (
      completed: number,
      total: number,
      result: string,
      index: number,
    ) => void,
  ): Promise<string[]> {
    if (profile.apiType === "plamo3") {
      this.buildPlamo3Options(sourceLanguage, targetLanguage, profile);
    }
    const results = new Array<string>(texts.length);
    const total = texts.length;
    const configuredConcurrency = normalizePageTranslationConcurrency(
      profile.pageTranslationConcurrency,
    );
    const concurrency = Math.min(total, configuredConcurrency);
    let nextIndex = 0;
    let completed = 0;

    const worker = async (): Promise<void> => {
      while (nextIndex < total) {
        if (signal.aborted) {
          throw new Error("Translation cancelled");
        }

        const index = nextIndex;
        nextIndex += 1;
        const text = texts[index] ?? "";
        let translatedText = "";

        if (text.trim().length > 0) {
          try {
            const result = await this.translate(
              text,
              sourceLanguage,
              targetLanguage,
              profile,
              signal,
            );
            translatedText = result.translatedText;
          } catch (error) {
            if (
              signal.aborted ||
              (error instanceof Error && error.name === "AbortError")
            ) {
              throw error;
            }
            // On error, keep original text
            console.error(`Failed to translate text at index ${index}:`, error);
            translatedText = text;
          }
        }

        results[index] = translatedText;
        completed += 1;
        onProgress(completed, total, translatedText, index);
      }
    };

    await Promise.all(Array.from({ length: concurrency }, worker));

    return results;
  }

  getLastResult(): string {
    return this.lastResult;
  }

  private buildRequestPayload(
    prompt: string,
    text: string,
    sourceLanguage: SupportedLanguage,
    targetLanguage: SupportedLanguage,
    profile: TranslationProfile,
    stream: boolean,
  ): ChatCompletionRequest | AnthropicMessageRequest {
    if (profile.apiType === "plamo3") {
      return {
        model: profile.model,
        messages: [{ role: "user", content: text }],
        chat_template_kwargs: this.buildPlamo3Options(
          sourceLanguage,
          targetLanguage,
          profile,
        ),
        temperature: 0,
        stop: ["<|plamo:tag|>", "<|plamo:bos|>"],
        stream,
      };
    }

    const systemPrompt = this.renderPromptTemplate(
      profile.systemPrompt,
      this.buildPromptTemplateVariables(text, sourceLanguage, targetLanguage),
    );

    if (profile.apiType === "anthropic") {
      return {
        model: profile.model,
        ...(systemPrompt.trim() ? { system: systemPrompt } : {}),
        messages: [
          {
            role: "user",
            content: prompt,
          },
        ],
        max_tokens: this.calculateAnthropicMaxTokens(prompt),
        temperature: 0,
        stream,
      };
    }

    return {
      model: profile.model,
      messages: [
        ...(systemPrompt.trim()
          ? [{ role: "system" as const, content: systemPrompt }]
          : []),
        { role: "user", content: prompt },
      ],
      stream,
    };
  }

  private buildPlamo3Options(
    sourceLanguage: SupportedLanguage,
    targetLanguage: SupportedLanguage,
    profile: TranslationProfile,
  ): NonNullable<ChatCompletionRequest["chat_template_kwargs"]> {
    const target = PLAMO3_LANGUAGE_CODES[targetLanguage];
    const source =
      sourceLanguage === "auto"
        ? undefined
        : PLAMO3_LANGUAGE_CODES[sourceLanguage];
    if (!target || (sourceLanguage !== "auto" && !source)) {
      throw new Plamo3LanguageError();
    }

    const options: NonNullable<ChatCompletionRequest["chat_template_kwargs"]> =
      { target_lang: target };
    if (source) {
      options.source_lang = source;
    }
    if (target === "ja" && profile.plamo3Form !== "auto") {
      options.form = profile.plamo3Form === "polite" ? "polite" : "plain";
    }
    return options;
  }

  private buildHeaders(profile: TranslationProfile): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };

    if (profile.apiType === "anthropic") {
      headers["anthropic-version"] = ANTHROPIC_VERSION;
      if (profile.apiKey) {
        headers["x-api-key"] = profile.apiKey;
      }
      return headers;
    }

    if (profile.apiKey) {
      headers["Authorization"] = `Bearer ${profile.apiKey}`;
    }

    return headers;
  }

  private calculateAnthropicMaxTokens(prompt: string): number {
    const estimatedTokens = Math.ceil(prompt.length / 2);
    const boundedByMinimum = Math.max(
      estimatedTokens,
      ANTHROPIC_MIN_MAX_TOKENS,
    );
    return Math.min(boundedByMinimum, ANTHROPIC_MAX_TOKENS);
  }

  private extractOpenAIContent(response: ChatCompletionResponse): string {
    return response.choices[0]?.message.content ?? "";
  }

  private extractAnthropicContent(response: AnthropicMessageResponse): string {
    return response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
  }

  private extractStreamContent(
    parsed: ChatCompletionChunk | AnthropicStreamChunk,
    apiType: ApiType,
  ): string {
    if (apiType === "anthropic") {
      const anthropicChunk = parsed as AnthropicStreamChunk;
      if (anthropicChunk.type === "error") {
        const message =
          anthropicChunk.error?.message ?? "Anthropic streaming error";
        throw new Error(message);
      }
      if (anthropicChunk.type === "content_block_delta") {
        return anthropicChunk.delta?.text ?? "";
      }
      return "";
    }

    const openAiChunk = parsed as ChatCompletionChunk;
    return openAiChunk.choices[0]?.delta.content ?? "";
  }

  private buildPrompt(
    text: string,
    sourceLanguage: SupportedLanguage,
    targetLanguage: SupportedLanguage,
    profile: TranslationProfile,
  ): string {
    return this.renderPromptTemplate(
      profile.userPromptTemplate,
      this.buildPromptTemplateVariables(text, sourceLanguage, targetLanguage),
    );
  }

  private buildPromptTemplateVariables(
    text: string,
    sourceLanguage: SupportedLanguage,
    targetLanguage: SupportedLanguage,
  ): PromptTemplateVariables {
    return {
      source_language: sourceLanguage,
      target_language: targetLanguage,
      source_language_zh: LANGUAGE_NAMES_ZH[sourceLanguage],
      target_language_zh: LANGUAGE_NAMES_ZH[targetLanguage],
      input_text: text,
      output_text: "",
    };
  }

  private renderPromptTemplate(
    template: string,
    variables: PromptTemplateVariables,
  ): string {
    return template.replace(
      /\{\{(source_language|target_language|source_language_zh|target_language_zh|input_text|output_text)\}\}/g,
      (_match, key: PromptTemplateVariable) => variables[key],
    );
  }

  private async executeWithRetry<T>(
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= this.retryConfig.maxRetries; attempt++) {
      if (signal?.aborted) {
        throw new Error("Request was cancelled");
      }

      try {
        return await fn();
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));

        // Don't retry on abort
        if (lastError.name === "AbortError" || signal?.aborted) {
          throw lastError;
        }

        // Don't retry on last attempt
        if (attempt === this.retryConfig.maxRetries) {
          break;
        }

        // Wait before retry
        await this.delay(this.retryConfig.retryInterval);
        console.warn(
          `Retry attempt ${attempt + 1}/${this.retryConfig.maxRetries}`,
        );
      }
    }

    throw lastError ?? new Error("Unknown error during retry");
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async fetchWithTimeout(
    url: string,
    options: RequestInit,
    timeout: number,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      controller.abort();
    }, timeout);

    // Combine signals if one was provided
    if (options.signal) {
      options.signal.addEventListener("abort", () => {
        controller.abort();
      });
    }

    try {
      return await fetch(url, {
        ...options,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeoutId);
    }
  }
}
