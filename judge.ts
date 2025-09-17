// src/judge.ts
import axios from "axios";

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "";
const JUDGE_MODEL = process.env.JUDGE_MODEL || "openai/gpt-4o-mini";
// any cheap reasoning model via OpenRouter is fine

export async function judgeFilter(
  queryAnalysis: any,
  candidates: Array<{
    _id: string;
    title?: string;
    summary?: string;
    canonicalId?: string;
    trendPhrases?: string[];
    taxonomy?: {
      domain?: string;
      mechanic?: string;
      style?: string;
      platformFeature?: string;
    };
    signals?: string[];
    keywords?: string[];
    description?: string;
  }>
): Promise<{ kept_ids: string[]; rejected_ids: string[] }> {
  if (!OPENROUTER_API_KEY || candidates.length === 0) {
    return { kept_ids: candidates.map((c) => c._id), rejected_ids: [] };
  }

  const allowedIds = candidates.map((c) => c._id);

  const system = [
    "You are a strict trend-matching judge for short videos.",
    'Return ONLY JSON with keys: { "kept_ids": string[], "rejected_ids": string[] }.',
    "Only include IDs from allowed_ids. Do not invent IDs.",
    "",
    "Goal: Decide if a candidate is the SAME TREND as the query.",
    "",
    "DEFINITIONS",
    "- Named phenomenon/meme: a recognized phrase (e.g., 'aura farming', 'ice bucket challenge', 'ai saree photo transformation').",
    "- Mechanic: content type (e.g., showcase, tutorial, challenge, review, ai-transformation, transition, duet/stitch).",
    "",
    "PRIMARY RULES",
    "1) If a named phenomenon/meme (normalized for hyphens/spacing) MATCHES exactly, KEEP — even if domain or mechanic differs.",
    "2) Otherwise, require **high alignment** across: canonical phrase / trend phrases AND mechanics.",
    "3) Be conservative: if uncertain, REJECT.",
    "",
    "AI vs NON-AI RULE",
    "- If one side is 'ai-transformation' (or has AI-conversion signals like 'ai-image-conversion','gemini','prompt-gating','comment-for-prompt') and the other is a non-AI mechanic such as 'showcase', REJECT — unless the named phenomenon explicitly matches (e.g., both explicitly about 'ai saree photo transformation').",
    "",
    "Reject when:",
    "- Different phenomenon/meme.",
    "- Only vague overlap (same domain like 'fashion' or shared entities like 'saree' without the same phenomenon).",
    "",
    "Normalization:",
    "- Treat alias/spacing/hyphenation as equivalent for named phenomena (e.g., 'aura farming', 'aura-farming', 'aurafarming').",
  ].join("\\n");

  const userPayload = {
    allowed_ids: allowedIds,
    query: {
      canonicalId: queryAnalysis.canonicalId,
      trendPhrases: queryAnalysis.trendPhrases,
      taxonomy: queryAnalysis.taxonomy,
      signals: queryAnalysis.signals,
      keywords: (queryAnalysis.keywords || []).slice(0, 12),
      summary: (queryAnalysis.summary || "").slice(0, 320),
      title: queryAnalysis.title || "",
    },
    candidates: candidates.map((c) => ({
      _id: c._id,
      canonicalId: c.canonicalId,
      trendPhrases: (c.trendPhrases || []).slice(0, 3),
      taxonomy: c.taxonomy || {},
      signals: (c.signals || []).slice(0, 8),
      keywords: (c.keywords || []).slice(0, 12),
      summary: (c.summary || "").slice(0, 280),
      title: c.title || "",
      description: (c.description || "").slice(0, 160),
    })),
    output_format: {
      kept_ids: "subset of allowed_ids that are truly same trend",
      rejected_ids: "the rest",
    },
  };

  const resp = await axios.post(
    "https://openrouter.ai/api/v1/chat/completions",
    {
      model: JUDGE_MODEL,
      temperature: 0,
      max_tokens: 800,
      messages: [
        { role: "system", content: [{ type: "text", text: system }] },
        {
          role: "user",
          content: [{ type: "text", text: JSON.stringify(userPayload) }],
        },
      ],
    },
    {
      headers: {
        Authorization: `Bearer ${OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
      },
      timeout: 60_000,
    }
  );

  const text = resp?.data?.choices?.[0]?.message?.content || "{}";
  try {
    const out = JSON.parse(text);
    const kept_ids = Array.isArray(out.kept_ids)
      ? out.kept_ids.filter((id: string) => allowedIds.includes(id))
      : [];
    const rejected_ids = Array.isArray(out.rejected_ids)
      ? out.rejected_ids.filter((id: string) => allowedIds.includes(id))
      : allowedIds.filter((id) => !kept_ids.includes(id));
    return { kept_ids, rejected_ids };
  } catch {
    // If LLM returns malformed JSON, fall back to keeping none (or all—your call)
    return { kept_ids: [], rejected_ids: allowedIds };
  }
}
