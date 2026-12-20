import { ConciergeResponse } from '../types';
import { supabase } from './supabase';

export interface ChatHistoryItem {
  role: 'user' | 'assistant';
  content: string;
}

export const chatWithConcierge = async (
  message: string,
  history: ChatHistoryItem[],
  noteContext?: string
): Promise<ConciergeResponse> => {
  try {
    const { data, error } = await supabase.functions.invoke('ai-concierge', {
      body: {
        message: message.trim().slice(0, 2000),
        history: history.slice(-16),
        noteContext: noteContext ? noteContext.trim().slice(0, 3000) : undefined,
      },
    });

    if (error) {
      const ctx = (error as any).context;
      let detail = '';
      if (ctx && typeof ctx.json === 'function') {
        const body = await ctx.json().catch(() => null);
        detail = body?.error || '';
      }
      return {
        text: detail || 'The Health Concierge service is currently unavailable. Please verify that the OpenRouter secret is configured in Supabase.',
        error: true,
      };
    }

    return {
      text: data?.text || 'I processed your request but received an empty response.',
      model: data?.model,
      sources: Array.isArray(data?.sources) ? data.sources : [],
    };
  } catch (err: any) {
    console.error('Concierge Error:', err);
    return {
      text: 'Connection to the Health Concierge was interrupted. Please try again in a moment.',
      error: true,
    };
  }
};
