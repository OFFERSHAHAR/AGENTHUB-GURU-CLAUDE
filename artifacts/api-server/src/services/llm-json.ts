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

const DEFAULT_GROQ_CHAIN = ["openai/gpt-oss-120b", "llama-3.3-70b-versatile", "llama-3.1-8b-instant"];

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
  if (!res.ok) throw new Error(`${model} HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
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
    for (const model of groqChain()) {
      try {
        const data = (await callOpenAiCompatible("https://api.groq.com/openai/v1", groqKey, model, messages, maxTokens)) as T;
        return { data, model: `groq/${model}` };
      } catch (err) {
        errors.push(String(err instanceof Error ? err.message : err));
      }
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
