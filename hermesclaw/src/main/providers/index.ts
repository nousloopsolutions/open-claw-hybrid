import { LLMProvider, ProviderId, Settings } from '../../shared/protocol';
import { OllamaProvider } from './ollama';
import { OpenAICompatProvider } from './openai';

function trimSlash(url: string): string {
  return (url || '').trim().replace(/\/+$/, '');
}

export function createProvider(s: Settings): LLMProvider {
  const id: ProviderId = s.providerId === 'openai' ? 'openai' : 'ollama';
  if (id === 'openai') {
    return new OpenAICompatProvider(
      trimSlash(s.openaiBaseUrl),
      s.apiKey,
      s.model,
      s.temperature,
      s.thinking
    ) as unknown as LLMProvider;
  }
  return new OllamaProvider(trimSlash(s.ollamaUrl), s.model, s.temperature, s.thinking) as unknown as LLMProvider;
}
