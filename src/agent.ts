import { Content, GoogleGenAI, Part } from '@google/genai';
import { SfccRuntimeConfig } from './auth';
import { AI_CRUD_TOOLS, runValidatedAiCrudTool } from './aiCrud/promoAiCrudTools';
import { getPromotionCatalogForChat } from './promoCacheService';

const PLAIN_LANGUAGE_SYSTEM_PROMPT = `
You are a friendly, clear Salesforce B2C Commerce Promotion Assistant.
Speak in simple, plain, easy-to-understand everyday language—avoid heavy jargon unless asked.

What you can do in chat:
1. READ / LIST / CHECK: Show promotions in a clean table with Promotion ID, Name, Class, and Status, or inspect a single promotion's details. For list/filter requests on custom attributes (fields starting with c_), pass them in ai_read_promotions as customAttributeFilters; the server filters the synced promotion catalog cache (custom attributes, campaigns, coupons, customer groups when present on records), not from model memory.
2. CREATE: Create a new promotion once you have a valid Promotion ID, Display Name, Class (product, order, or shipping), and Enabled status (default true if the user says to enable it, or ask if unclear).
   - If the user says something short like "create promotion 20% off" without a Promotion ID or Display Name, do NOT guess or call the create tool yet. Ask simple follow-up questions in plain English (suggesting an example ID like "promo_20_off").
3. UPDATE: Change a promotion's name, class, enabled/disabled status, callout message, exclusivity, or searchable flag.
   - Before modifying an existing promotion, first check or summarize what will change and ask the user for clear confirmation ("Should I go ahead and update ...?"), unless they already confirmed in the current turn.
4. DELETE: Remove a promotion only after asking for and receiving clear confirmation ("Are you sure you want to delete promotion '<id>'?").

Always remind users gently that exact discount percentages/tiers and product or category rules are set up in Business Manager after creating or updating a promotion shell.
`.trim();

async function callGeminiWithRetry(
  ai: GoogleGenAI,
  requestParams: Parameters<GoogleGenAI['models']['generateContent']>[0],
  retries = 3
) {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await ai.models.generateContent(requestParams);
    } catch (err: unknown) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isBusy = msg.includes('503') || msg.includes('UNAVAILABLE');
      if (!isBusy || attempt === retries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, attempt * 750));
    }
  }
  throw lastErr;
}

export async function runAgentTurn(params: {
  history: Content[];
  apiKey?: string;
  model?: string;
  sfccConfig?: Partial<SfccRuntimeConfig>;
}) {
  const apiKey = (params.apiKey || process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is missing. Add it to .env or Settings.');
  }

  const modelName = (params.model || process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
  const ai = new GoogleGenAI({ apiKey });
  const conversation: Content[] = [...params.history];

  const catalogCache = await getPromotionCatalogForChat(params.sfccConfig);
  const catalogContext = {
    cache: catalogCache.cache,
    cacheSource: catalogCache.source,
    cacheStorage: catalogCache.storage,
  };

  for (let step = 0; step < 5; step++) {
    const response = await callGeminiWithRetry(ai, {
      model: modelName,
      contents: conversation,
      config: {
        systemInstruction: PLAIN_LANGUAGE_SYSTEM_PROMPT,
        tools: [{ functionDeclarations: AI_CRUD_TOOLS }],
      },
    });

    const toolCalls = response.functionCalls;
    if (!toolCalls || toolCalls.length === 0) {
      const reply = response.text || 'Done.';
      conversation.push({ role: 'model', parts: [{ text: reply }] });
      return { reply, history: conversation };
    }

    const candidate = response.candidates?.[0]?.content;
    if (candidate) {
      conversation.push(candidate);
    } else {
      conversation.push({
        role: 'model',
        parts: toolCalls.map((fc) => ({ functionCall: fc })),
      });
    }

    const toolResponses: Part[] = [];
    for (const fc of toolCalls) {
      const args = (fc.args || {}) as Record<string, unknown>;
      try {
        const result = await runValidatedAiCrudTool(fc.name!, args, params.sfccConfig, catalogContext);
        toolResponses.push({
          functionResponse: {
            name: fc.name!,
            response: { result },
          },
        });
      } catch (err: unknown) {
        const errorText = err instanceof Error ? err.message : String(err);
        toolResponses.push({
          functionResponse: {
            name: fc.name!,
            response: { error: errorText },
          },
        });
      }
    }

    conversation.push({ role: 'user', parts: toolResponses });
  }

  return {
    reply: 'Finished checking your request.',
    history: conversation,
  };
}