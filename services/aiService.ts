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
    const { data: { session } } = await supabase.auth.getSession();
    const accessToken = session?.access_token;
    if (!accessToken) {
      return {
        text: 'Please sign in again to use the Health Concierge.',
        error: true,
      };
    }

    const body = {
      message: message.trim().slice(0, 2000),
      history: history.slice(-16),
      noteContext: noteContext ? noteContext.trim().slice(0, 3000) : undefined,
    };

    // Primary: server-side Netlify Function (reads GEMINI_API_KEY from Functions-only secret)
    const res = await fetch('/.netlify/functions/ai-concierge', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (res.ok) {
      const data = await res.json();
      return {
        text: data?.text || 'I processed your request but received an empty response.',
        model: data?.model,
        sources: Array.isArray(data?.sources) ? data.sources : [],
      };
    }

    // Fallback when running plain `vite dev` locally (no Netlify Function runtime)
    if (res.status === 404) {
      const { data, error } = await supabase.functions.invoke('ai-concierge', { body });
      if (!error && data?.text) {
        return {
          text: data.text,
          model: data.model,
          sources: Array.isArray(data.sources) ? data.sources : [],
        };
      }
      return {
        text: 'AI Concierge runs through the Netlify Function on production (or configure OPENROUTER_API_KEY on Supabase Edge Functions for local dev).',
        error: true,
      };
    }

    const errJson = await res.json().catch(() => null);
    return {
      text: errJson?.error || `The Health Concierge returned an error (HTTP ${res.status}).`,
      error: true,
    };
  } catch (err) {
    console.error('Concierge Error:', err);
    return {
      text: 'Connection to the Health Concierge was interrupted. Please try again in a moment.',
      error: true,
    };
  }
};
