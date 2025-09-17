// ---------- Imports ----------
import express, { Request, Response, NextFunction } from "express";
import mongoose from "mongoose";
import fs from "fs";
import axios from "axios";
import "dotenv/config";
import cors from "cors";

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "";
const OPENROUTER_MODEL =
  process.env.OPENROUTER_MODEL || "anthropic/claude-3.5-sonnet";
const FRAME_COUNT = Number(process.env.FRAME_COUNT || 8);
import {
  AnalyzeResult,
  IAnalyzer,
  TrendAnalysis,
  Video,
  VideoInput,
} from "./models";
import {
  assert,
  buildAnalysisPrompt,
  buildSearchTokensFromAnalysis,
  canonicalizeGeneric,
  downloadToTemp,
  escapeRegex,
  extractFrames,
  jaccardSimilarity,
  normalizeToken,
  pickDistinctiveTerms,
  pMap,
  sanitizeStrArray,
  tokenVariants,
} from "./utils";
import { judgeFilter } from "./judge";

// ---------- Config ----------
const PORT = Number(process.env.PORT || 8000);
const MONGODB_URI =
  process.env.MONGODB_URI || "mongodb://localhost:27017/video_trends";
const ANALYZER_BACKEND = (process.env.ANALYZER_BACKEND || "mock").toLowerCase();
const DIRECT_VIDEO_ANALYSIS =
  String(process.env.DIRECT_VIDEO_ANALYSIS || "false").toLowerCase() === "true";
const MAX_CONCURRENCY = Number(process.env.MAX_CONCURRENCY || 3);

class OpenRouterAnalyzer implements IAnalyzer {
  private async postOpenRouter(payload: any) {
    // simple 429 retry
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await axios.post(
          "https://openrouter.ai/api/v1/chat/completions",
          payload,
          {
            headers: {
              Authorization: `Bearer ${OPENROUTER_API_KEY}`,
              "Content-Type": "application/json",
              // Optional but nice:
              // "HTTP-Referer": "https://your-app.example.com",
              // "X-Title": "Video Trend Analyzer",
            },
            timeout: 90_000,
          }
        );
      } catch (e: any) {
        console.log("------------------error coming here");
        if (e?.response?.status === 429 && attempt < 2) {
          await new Promise((r) => setTimeout(r, (attempt + 1) * 2000));
          continue;
        }
        throw e;
      }
    }
  }

  async analyze(meta: VideoInput): Promise<AnalyzeResult> {
    const prompt = buildAnalysisPrompt(meta);

    // metadata-only path (no frames)
    if (!DIRECT_VIDEO_ANALYSIS) {
      const resp = await this.postOpenRouter({
        model: OPENROUTER_MODEL,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: `Video URL: ${meta.url}\n\n${prompt}` },
            ],
          },
        ],
        temperature: 0.2,
        max_tokens: 1024,
      });
      const text: string = resp?.data?.choices?.[0]?.message?.content ?? "";
      const analysis = JSON.parse(text) as TrendAnalysis;
      return { analysis };
    }

    // frames path
    let dl;
    try {
      dl = await downloadToTemp(meta.url);
    } catch {
      // fallback to metadata-only if download fails
      const resp = await this.postOpenRouter({
        model: OPENROUTER_MODEL,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: `Video URL: ${meta.url}\n\n${prompt}` },
            ],
          },
        ],
        temperature: 0.2,
        max_tokens: 1024,
      });
      const text: string = resp?.data?.choices?.[0]?.message?.content ?? "";
      const analysis = JSON.parse(text) as TrendAnalysis;
      return { analysis };
    }

    let frames: string[] = [];
    try {
      frames = await extractFrames(dl.path, FRAME_COUNT);
    } catch {
      // fallback if ffmpeg missing
      const resp = await this.postOpenRouter({
        model: OPENROUTER_MODEL,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: `Video URL: ${meta.url}\n\n${prompt}` },
            ],
          },
        ],
        temperature: 0.2,
        max_tokens: 1024,
      });
      const text: string = resp?.data?.choices?.[0]?.message?.content ?? "";
      const analysis = JSON.parse(text) as TrendAnalysis;
      return { analysis, mimeType: dl.mimeType, fileName: dl.fileName };
    }

    const images = await Promise.all(
      frames.map((f) => fs.promises.readFile(f, "base64"))
    );
    const messageContent = [
      { type: "text", text: prompt },
      ...images.map((b64) => ({
        type: "image_url",
        image_url: { url: `data:image/jpeg;base64,${b64}` },
      })),
    ];

    const resp = await this.postOpenRouter({
      model: OPENROUTER_MODEL,
      messages: [{ role: "user", content: messageContent }],
      temperature: 0.2,
      max_tokens: 1024,
    });

    const text: string = resp?.data?.choices?.[0]?.message?.content ?? "";
    const analysis = JSON.parse(text) as TrendAnalysis;
    return { analysis, mimeType: dl.mimeType, fileName: dl.fileName };
  }
}
export async function embedText(text: string): Promise<number[] | null> {
  if (!OPENROUTER_API_KEY) return null; // graceful fallback

  try {
    const resp = await axios.post(
      "https://openrouter.ai/api/v1/embeddings",
      { model: "openai/text-embedding-3-small", input: text },
      {
        headers: { Authorization: `Bearer ${OPENROUTER_API_KEY}` },
        timeout: 60000,
      }
    );
    return resp?.data?.data?.[0]?.embedding ?? null;
  } catch {
    return null; // on error, fall back to token-based retrieval
  }
}

/** Cosine similarity between two vectors */
export function cosine(a: number[], b: number[]): number {
  let dot = 0,
    na = 0,
    nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
// ---------- Analyzer Selector ----------
const analyzer = new OpenRouterAnalyzer();

// ---------- Express App ----------
const app = express();
app.use(express.json({ limit: "10mb" }));

//parser

const allowedOrigin = [
  "https://docker-stage.passionbits.io",
  "http://localhost:5174",
  "https://creator.passionbits.io",
  "https://creator-stage.passionbits.io",
  "http://localhost:5173",
  "http://localhost:5175",
  "http://localhost:5176",
  "http://localhost:3000",
  "https://admin.passionbits.io",
  "https://passionbits.io",
  "https://beta.passionbits.io",
  "https://admin-stage.passionbits.io",
  "https://stage.passionbits.io",
  "https://admin-v2.passionbits.io",
];
app.use(
  cors({
    origin: allowedOrigin,
    credentials: true,
  })
);
// Health
app.get("/health", (_req, res) =>
  res.json({
    ok: true,
    backend: ANALYZER_BACKEND,
    directVideo: DIRECT_VIDEO_ANALYSIS,
  })
);

// List/search stored videos
app.get("/api/videos", async (req, res, next) => {
  try {
    const q = String(req.query.q || "").trim();
    const filter: any = {};
    if (q) filter.$text = { $search: q };
    const items = await Video.find(filter)
      .sort({ updatedAt: -1 })
      .limit(200)
      .lean();
    res.json({ items });
  } catch (e) {
    next(e);
  }
});

// Batch analyze & upsert
// Batch analyze & upsert
app.post(
  "/api/videos/analyze-batch",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { videos, force } = req.body || {};
      //   ERROR THROW IF THERE IS NOT DATA
      assert(
        Array.isArray(videos) && videos.length > 0,
        "Body.videos must be a non-empty array"
      );

      const inputs: VideoInput[] = videos.map((v: any) =>
        typeof v === "string"
          ? { url: v }
          : {
              url: String(v.url),
              title: v.title ? String(v.title) : undefined,
              description: v.description ? String(v.description) : undefined,
              keywords: sanitizeStrArray(v.keywords, 64),
            }
      );

      const results = await pMap(
        inputs,
        async (meta) => {
          const existing = await Video.findOne({ url: meta.url });
          if (existing && !force && existing.analysis)
            return existing.toObject();

          const { analysis, mimeType, fileName } = await analyzer.analyze(meta);
          const analysiss = canonicalizeGeneric(meta, analysis);
          // Build richer labels (keeps legacy fields useful for browsing)
          const trendLabels = [
            analysis.primaryTrend,
            ...(analysis.subTrends || []),
            ...(analysis.trendPhrases || []),
            analysis.canonicalId
              ? `[canon] ${analysis.canonicalId}`
              : undefined,
            analysis.taxonomy?.domain
              ? `[domain] ${analysis.taxonomy.domain}`
              : undefined,
            analysis.taxonomy?.mechanic
              ? `[mechanic] ${analysis.taxonomy.mechanic}`
              : undefined,
            analysis.taxonomy?.style
              ? `[style] ${analysis.taxonomy.style}`
              : undefined,
            analysis.taxonomy?.platformFeature
              ? `[feature] ${analysis.taxonomy.platformFeature}`
              : undefined,
            ...(analysis.signals || []).map((s) => `[signal] ${s}`),
          ].filter(Boolean) as string[];

          const trendLabelsNorm = trendLabels.map(normalizeToken);

          // Search tokens already include canonicalId/taxonomy/signals via your new util
          const searchTokens = Array.from(
            new Set([
              ...buildSearchTokensFromAnalysis(analysis),
              ...trendLabelsNorm,
            ])
          );

          // OPTIONAL: dense embedding (if you added it)
          let embedding: number[] | undefined = undefined;
          try {
            // If you created `toEmbedText`, use it; otherwise inline something similar
            const embedPayload = [
              meta.title || "",
              analysis.summary || "",
              analysis.primaryTrend || "",
              ...(analysis.trendPhrases || []),
              ...(analysis.subTrends || []),
              analysis.taxonomy?.domain || "",
              analysis.taxonomy?.mechanic || "",
              analysis.taxonomy?.style || "",
              analysis.taxonomy?.platformFeature || "",
              ...(analysis.keywords || []),
              ...(analysis.signals || []),
              ...(analysis.hashtags || []),
            ]
              .filter(Boolean)
              .join(" • ");

            const e = embedPayload;
            if (e && Array.isArray(e)) embedding = e;
          } catch {
            /* ignore */
          }

          const doc = await Video.findOneAndUpdate(
            { url: meta.url },
            {
              $set: {
                url: meta.url,
                title: meta.title,
                description: meta.description,
                providedKeywords: sanitizeStrArray(meta.keywords, 64),
                analysis,
                trendLabels,
                trendLabelsNorm,
                searchTokens,
                embedding, // <- optional
                analyzedAt: new Date(),
                mimeType,
                fileName,
              },
            },
            { upsert: true, new: true }
          );

          return doc.toObject();
        },
        MAX_CONCURRENCY
      );

      res.json({ items: results });
    } catch (e) {
      next(e);
    }
  }
);

// Analyze one and find related from DB
app.post(
  "/api/recommendations",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { url, title, description, keywords, limit } = req.body || {};
      assert(typeof url === "string" && url.length > 0, "Body.url is required");

      const meta: VideoInput = {
        url,
        title,
        description,
        keywords: sanitizeStrArray(keywords, 64),
      };
      const { analysis } = await analyzer.analyze(meta);
      const analysiss = canonicalizeGeneric(meta, analysis);

      // Build query tokens from the richer analysis
      const phrases = [
        analysis.primaryTrend,
        ...(analysis.subTrends || []),
        ...(analysis.trendPhrases || []),
      ].filter(Boolean);
      const canon =
        analysis.canonicalId || normalizeToken(analysis.primaryTrend || "");

      // trends you already have:
      const trends = [
        analysis.primaryTrend,
        ...(analysis.subTrends || []),
      ].filter(Boolean);

      // normalized tokens from the fresh analysis:
      const trendNorms = trends.map(normalizeToken);

      const queryTokensBase = Array.from(
        new Set([
          ...buildSearchTokensFromAnalysis(analysis),
          canon,
          normalizeToken(analysis.taxonomy?.domain || ""),
          normalizeToken(analysis.taxonomy?.mechanic || ""),
          normalizeToken(analysis.taxonomy?.style || ""),
          normalizeToken(analysis.taxonomy?.platformFeature || ""),
          ...(analysis.signals || []).map(normalizeToken),
        ])
      );

      // ✅ expand with variants
      const queryTokens = Array.from(
        new Set(queryTokensBase.flatMap(tokenVariants))
      );

      // 1) token prefilter
      let candidates = await Video.find({ searchTokens: { $in: queryTokens } })
        .limit(800)
        .lean();

      if (candidates.length < 10) {
        const terms = pickDistinctiveTerms(analysis); // e.g., ["aura", "marquez", "motogp"]
        const ors = terms.flatMap((term) => [
          { "analysis.keywords": { $regex: new RegExp(term, "i") } },
          { "analysis.hashtags": { $regex: new RegExp(term, "i") } },
          { searchTokens: { $regex: new RegExp(`(^|-)${term}(-|$)`, "i") } }, // match within hyphenated tokens
          {
            searchTokens: { $regex: new RegExp(term.replace(/\s+/g, ""), "i") },
          }, // match nosp variant
        ]);
        if (ors.length) {
          const extra = await Video.find({ $or: ors }).limit(800).lean();
          const seen = new Set(candidates.map((c) => String(c._id)));
          for (const e of extra)
            if (!seen.has(String(e._id))) candidates.push(e);
        }
      }

      console.log("-----Results from first query", candidates);

      // 2) fallback: canonicalId equality
      if (candidates.length === 0 && canon) {
        const canonRx = new RegExp(`^${escapeRegex(canon)}$`, "i");
        candidates = await Video.find({ "analysis.canonicalId": canonRx })
          .limit(800)
          .lean();
      }

      // 3) final fallback: $text
      if (candidates.length === 0) {
        const q = [
          ...(analysis.keywords || []),
          analysis.primaryTrend,
          ...(analysis.trendPhrases || []),
        ]
          .filter(Boolean)
          .join(" ");
        if (q.trim()) {
          candidates = await Video.find({ $text: { $search: q } })
            .limit(400)
            .lean();
        }
      }

      // Compact payload for judge
      // build compact payload
      const TOP_K = 40;
      const queryCompact = {
        canonicalId: analysis.canonicalId || "",
        primaryTrend: analysis.primaryTrend || "",
        trendPhrases: (analysis.trendPhrases || []).slice(0, 3),
        subTrends: (analysis.subTrends || []).slice(0, 6),
        keywords: (analysis.keywords || []).slice(0, 14),
        hashtags: (analysis.hashtags || []).slice(0, 10),
        entities: (analysis.entities || []).slice(0, 8),
        summary: (analysis.summary || "").slice(0, 360),
        taxonomy: analysis.taxonomy || {},
        signals: (analysis.signals || []).slice(0, 8),
      };

      const compact = candidates.slice(0, TOP_K).map((c) => ({
        _id: String(c._id),
        title: c.title || "",
        description: (c.description || "").slice(0, 200),
        canonicalId: c.analysis?.canonicalId || "",
        primaryTrend: c.analysis?.primaryTrend || "",
        trendPhrases: (c.analysis?.trendPhrases || []).slice(0, 3),
        subTrends: (c.analysis?.subTrends || []).slice(0, 6),
        keywords: (c.analysis?.keywords || []).slice(0, 14),
        hashtags: (c.analysis?.hashtags || []).slice(0, 10),
        entities: (c.analysis?.entities || []).slice(0, 8),
        summary: (c.analysis?.summary || "").slice(0, 320),
        taxonomy: c.analysis?.taxonomy || {},
        signals: (c.analysis?.signals || []).slice(0, 8),
      }));

      // pass the compacted query object to the judge:
      const { kept_ids } = await judgeFilter(queryCompact, compact);
      const keepSet = new Set(kept_ids);

      // Keep order as DB returned; slice N
      const N = Math.min(Number(limit || 12), 50);
      const filtered = candidates
        .filter((c) => keepSet.has(String(c._id)))
        .slice(0, N);

      // Re-hydrate full docs if you need full `video` (optional):
      const fullDocs = await Video.find({
        _id: { $in: filtered.map((f) => f._id) },
      }).lean();
      const fullMap = new Map(fullDocs.map((d) => [String(d._id), d]));
      const related = filtered.map((f) => ({
        score: 1.0,
        video: fullMap.get(String(f._id)) || f,
      }));

      return res.json({ queryAnalysis: analysis, related });

      //   // ---- Scoring (hybrid) ----
      //   const qKeywords = (analysis.keywords || []).map((k) => k.toLowerCase());
      //   const phrasesQ = phrases.map((p) => p.toLowerCase());
      //   const taxQ = [
      //     analysis.taxonomy?.domain,
      //     analysis.taxonomy?.mechanic,
      //     analysis.taxonomy?.style,
      //     analysis.taxonomy?.platformFeature,
      //   ]
      //     .filter(Boolean)
      //     .map((x) => String(x).toLowerCase());
      //   const sigQ = (analysis.signals || []).map((s) => s.toLowerCase());

      //   const scored = candidates
      //     .map((c) => {
      //       const a = (c.analysis as any) || {};
      //       const phrasesC = (
      //         [
      //           a?.primaryTrend,
      //           ...(a?.subTrends || []),
      //           ...(a?.trendPhrases || []),
      //         ].filter(Boolean) as string[]
      //       ).map((x) => x.toLowerCase());

      //       const canonEq = (a.canonicalId || "") === canon ? 1 : 0;
      //       const phraseSim = jaccardSimilarity(phrasesQ, phrasesC);
      //       const kwSim = jaccardSimilarity(
      //         qKeywords,
      //         (a.keywords || []).map((k: string) => k.toLowerCase())
      //       );
      //       const taxC = [
      //         a.taxonomy?.domain,
      //         a.taxonomy?.mechanic,
      //         a.taxonomy?.style,
      //         a.taxonomy?.platformFeature,
      //       ]
      //         .filter(Boolean)
      //         .map((x: string) => x.toLowerCase());
      //       const taxSim = jaccardSimilarity(taxQ, taxC);
      //       const sigC = (a.signals || []).map((s: string) => s.toLowerCase());
      //       const sigSim = jaccardSimilarity(sigQ, sigC);

      //       // vector similarity if both sides have embeddings
      //       let vec = 0;
      //       //   if (
      //       //     qEmbedding &&
      //       //     Array.isArray(c?.embedding) &&
      //       //     c.embedding?.length
      //       //   ) {
      //       //     vec = cosine(qEmbedding, c.embedding as number[]);
      //       //   }

      //       // small summary overlap
      //       const sumWordsQ = new Set(
      //         (analysis.summary || "")
      //           .toLowerCase()
      //           .split(/[^a-z0-9]+/g)
      //           .filter(Boolean)
      //       );
      //       const sumWordsC = new Set(
      //         (a.summary || "")
      //           .toLowerCase()
      //           .split(/[^a-z0-9]+/g)
      //           .filter(Boolean)
      //       );
      //       let inter = 0;
      //       sumWordsQ.forEach((w) => {
      //         if (sumWordsC.has(w)) inter++;
      //       });
      //       const sumSim =
      //         sumWordsQ.size + sumWordsC.size
      //           ? inter / new Set([...sumWordsQ, ...sumWordsC]).size
      //           : 0;

      //       const score =
      //         0.4 * (vec || 0) +
      //         0.25 * phraseSim +
      //         0.15 * canonEq +
      //         0.1 * kwSim +
      //         0.07 * taxSim +
      //         0.02 * sigSim +
      //         0.01 * sumSim;

      //       return { item: c, score };
      //     })
      //     .sort((a, b) => b.score - a.score);

      //   const N = Math.min(Number(limit || 12), 50);
      //   res.json({
      //     queryAnalysis: analysis,
      //     related: scored
      //       .slice(0, N)
      //       .map((x) => ({ score: Number(x.score.toFixed(4)), video: x.item })),
      //   });
    } catch (e) {
      next(e);
    }
  }
);

// Error handler
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(400).json({ error: err?.message || "Unexpected error" });
});

// ---------- Bootstrap ----------
async function main() {
  await mongoose.connect(MONGODB_URI);
  console.log("MongoDB connected");
  app.listen(PORT, () =>
    console.log(`API listening on http://localhost:${PORT}`)
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
