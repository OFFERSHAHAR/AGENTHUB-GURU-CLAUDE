/**
 * Small JSON-mode chat helper for the customer agents.
 * Walks a model chain on Groq (GROQ_MODELS env, comma separated) and, if set,
 * OpenAI. Returns the parsed JSON object and which model answered.
 */
import { logger } from "../lib/logger";

export interface LlmMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

// Each Groq model has its own rate-limit bucket; unavailable ones fail fast (404) and are skipped.
const DEFAULT_GROQ_CHAIN = [
  "openai/gpt-oss-120b",
  "moonshotai/kimi-k2-instruct-0905",
  "qwen/qwen3-32b",
  "meta-llama/llama-4-maverick-17b-128e-instruct",
  "openai/gpt-oss-20b",
  "meta-llama/llama-4-scout-17b-16e-instruct",
];
const unavailable = new Set<string>();

function groqChain(): string[] {
  const env = process.env.GROQ_MODELS?.split(",").map((s) => s.trim()).filter(Boolean);
  return env?.length ? env : DEFAULT_GROQ_CHAIN;
}

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new Error("no JSON object in model output");
  }
}

async function callOpenAiCompatible(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: LlmMessage[],
  maxTokens: number,
): Promise<unknown> {
  const body: Record<string, unknown> = {
    model,
    messages,
    temperature: 0.3,
    max_tokens: maxTokens,
    response_format: { type: "json_object" },
  };
  if (model.startsWith("openai/gpt-oss")) body.reasoning_effort = "low";
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45_000),
  });
  if (!res.ok) {
    const text = await res.text();
    // JSON mode rejected a plain-text answer: the text itself is usually a good reply.
    if (res.status === 400 && text.includes("json_validate_failed")) {
      try {
        const failed = (JSON.parse(text) as { error?: { failed_generation?: string } }).error?.failed_generation ?? "";
        try { return extractJson(failed); } catch { if (failed.trim()) return { reply: failed.trim(), __plain: true }; }
      } catch { /* fall through */ }
    }
    const err = new Error(`${model} HTTP ${res.status}: ${text.slice(0, 300)}`) as Error & { status?: number; retryAfter?: number };
    err.status = res.status;
    const m = text.match(/try again in ([\d.]+)s/);
    if (m) err.retryAfter = Number(m[1]);
    throw err;
  }
  const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  const content = data.choices?.[0]?.message?.content ?? "";
  return extractJson(content);
}

export async function chatJson<T = Record<string, unknown>>(
  messages: LlmMessage[],
  maxTokens = 1500,
): Promise<{ data: T; model: string }> {
  const errors: string[] = [];
  const groqKey = process.env.GROQ_API_KEY;
  if (groqKey) {
    const chain = groqChain().filter((m) => !unavailable.has(m));
    for (let pass = 0; pass < 2; pass++) {
      let shortestWait = Infinity;
      for (const model of chain) {
        if (unavailable.has(model)) continue;
        try {
          const data = (await callOpenAiCompatible("https://api.groq.com/openai/v1", groqKey, model, messages, maxTokens)) as T;
          return { data, model: `groq/${model}` };
        } catch (err) {
          const e = err as Error & { status?: number; retryAfter?: number };
          if (e.status === 404) unavailable.add(model);
          if (e.status === 429) shortestWait = Math.min(shortestWait, e.retryAfter ?? 5);
          errors.push(String(e.message ?? e));
        }
      }
      // Everything rate-limited: wait once (max 12s) and try again.
      if (pass === 0 && Number.isFinite(shortestWait) && shortestWait <= 12) {
        await new Promise((r) => setTimeout(r, (shortestWait + 0.5) * 1000));
        continue;
      }
      break;
    }
  }
  const openaiKey = process.env.OPENAI_API_KEY;
  if (openaiKey) {
    try {
      const data = (await callOpenAiCompatible("https://api.openai.com/v1", openaiKey, "gpt-4o-mini", messages, maxTokens)) as T;
      return { data, model: "openai/gpt-4o-mini" };
    } catch (err) {
      errors.push(String(err instanceof Error ? err.message : err));
    }
  }
  logger.error({ errors }, "[llm-json] all models failed");
  throw new Error(errors.length ? errors.join(" | ") : "no LLM API key configured (GROQ_API_KEY)");
}

/** Log which Groq models this key can use (once, at startup). */
export async function logAvailableGroqModels(): Promise<void> {
  const key = process.env.GROQ_API_KEY;
  if (!key || process.env.NODE_ENV === "test") return;
  try {
    const res = await fetch("https://api.groq.com/openai/v1/models", { headers: { Authorization: `Bearer ${key}` } });
    const data = (await res.json()) as { data?: { id: string }[] };
    logger.info({ models: data.data?.map((m) => m.id) }, "[llm-json] groq models available");
  } catch (err) {
    logger.warn({ err }, "[llm-json] could not list groq models");
  }
}
