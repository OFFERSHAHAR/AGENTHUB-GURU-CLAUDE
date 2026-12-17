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
const DEFAULT_GROQ_CHAIN = ["openai/gpt-oss-120b", "qwen/qwen3.8-27b", "openai/gpt-oss-20b"];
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
  temperature = 0.3,
): Promise<unknown> {
  const body: Record<string, unknown> = {
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
    response_format: { type: "json_object" },
  };
  if (model.startsWith("openai/gpt-oss")) body.reasoning_effort = "low";
  if (model.startsWith("qwen/")) body.reasoning_format = "hidden";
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
  temperature = 0.3,
): Promise<{ data: T; model: string }> {
  const errors: string[] = [];
  const anthropicKey = process.env.ANTHROPIC_API_KEY;
  if (anthropicKey) {
    const model = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
    try {
      const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n") +
        "\n\nReturn only a single valid JSON object, no prose around it.";
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": anthropicKey, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model, max_tokens: maxTokens, temperature, system,
          messages: messages.filter((m) => m.role !== "system").map((m) => ({ role: m.role, content: m.content })),
        }),
        signal: AbortSignal.timeout(45_000),
      });
      if (!res.ok) throw new Error(`${model} HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const data = (await res.json()) as { content?: { type: string; text?: string }[] };
      const text = (data.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
      try {
        return { data: extractJson(text) as T, model: `anthropic/${model}` };
      } catch {
        if (text.trim()) return { data: { reply: text.trim() } as T, model: `anthropic/${model}` };
        throw new Error("empty response");
      }
    } catch (err) {
      errors.push(String(err instanceof Error ? err.message : err));
    }
  }
  const groqKey = process.env.GROQ_API_KEY;
  if (groqKey) {
    const chain = groqChain().filter((m) => !unavailable.has(m));
    for (let pass = 0; pass < 2; pass++) {
      let shortestWait = Infinity;
      for (const model of chain) {
        if (unavailable.has(model)) continue;
        try {
          const data = (await callOpenAiCompatible("https://api.groq.com/openai/v1", groqKey, model, messages, maxTokens, temperature)) as T;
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
      const data = (await callOpenAiCompatible("https://api.openai.com/v1", openaiKey, "gpt-4o-mini", messages, maxTokens, temperature)) as T;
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
