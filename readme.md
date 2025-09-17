# Video Trend Analyzer API

An Express + MongoDB service that **analyzes short‑form videos**, assigns **trend taxonomy** (primary trend, sub‑trends, signals, canonical slug), and returns **high‑precision recommendations** for the _same trend_. It supports both **metadata‑only** and **frame‑aware** analysis via OpenRouter LLMs, and performs **mechanic‑aware filtering** to avoid false matches (e.g., filtering AI transformations when the query is a real‑world showcase).

---

## Table of Contents

1. [Feature Highlights](#feature-highlights)
2. [System Architecture](#system-architecture)
3. [Data Model](#data-model)
4. [Taxonomy & Signals](#taxonomy--signals)
5. [Analysis Pipeline](#analysis-pipeline)
6. [Judge & Trend Matching](#judge--trend-matching)
7. [API Reference](#api-reference)
8. [Environment Variables](#environment-variables)
9. [Running Locally](#running-locally)
10. [Production Notes](#production-notes)
11. [Indexes & Retrieval Quality](#indexes--retrieval-quality)
12. [Extending the System](#extending-the-system)
13. [Testing](#testing)
14. [FAQ](#faq)
15. [License](#license)

---

## Feature Highlights

- **LLM‑powered video analysis** via OpenRouter with a strict JSON output prompt.
- **Dual analysis paths**: metadata‑only and frame‑aware (FFmpeg frame extraction).
- **Rich trend schema**: `primaryTrend`, `subTrends`, `trendPhrases`, `taxonomy`, `signals`, `canonicalId`.
- **Mechanic‑aware filtering**: e.g., reject `ai-transformation` candidates when the query is a `showcase` (unless the same named phenomenon is explicitly matched).
- **Compact judging stage**: low‑latency LLM check to decide if a candidate is the _same trend_.
- **Fast retrieval**: tokenized `searchTokens` + optional dense embeddings (plug‑in ready).
- **Resilient**: 429 retries to OpenRouter, fallbacks when frames or downloads fail.

---

## System Architecture

```
Client → /api/recommendations
        ├─► Analyze (OpenRouterAnalyzer)
        │    ├─ metadata-only OR
        │    └─ frame-aware (download → ffmpeg extract → LLM vision)
        ├─► Candidate Retrieval (MongoDB via searchTokens + fallbacks)
        ├─► Mechanic-Aware Prefilter (AI vs Non-AI rules)
        ├─► Judge (LLM thin pass on compact data)
        └─► Return { queryAnalysis, related[] }
```

**Key modules**

- `OpenRouterAnalyzer` — calls OpenRouter chat/vision to produce `TrendAnalysis` JSON.
- `utils.ts` — frame extraction, tokenization, normalization, prompt builder, etc.
- `judge.ts` — strict LLM judge that decides same‑trend matches on compact payload.
- Express routes in `index.ts` — health, batch analyze, list, and recommendations.

---

## Data Model

The `Video` collection stores a normalized analysis result and helpful retrieval fields.

```ts
interface TrendAnalysis {
  summary: string;
  primaryTrend: string; // e.g., "AI saree photo transformation"
  subTrends: string[]; // additional specific phrases
  language?: string;
  entities?: string[];
  actions?: string[];
  locations?: string[];
  keywords?: string[]; // 6–20 keywords
  hashtags?: string[]; // 4–10 tags (no '#')
  confidence?: number; // 0–1
  trendPhrases?: string[]; // 1–3 canonical/near-canonical phrases
  taxonomy?: {
    // coarse content descriptors
    domain?: string; // fashion, food, travel, music, ...
    mechanic?: string; // showcase, tutorial, challenge, ai-transformation, ...
    style?: string; // cinematic, montage, meme, ...
    platformFeature?: string; // capcut-template, duet, stitch, ...
  };
  signals?: string[]; // comment-for-prompt, before-after, etc.
  canonicalId: string; // slug from trendPhrases[0]
  safety?: { nsfw: boolean; violence: boolean; minors: boolean };
}
```

Saved document (simplified):

```ts
{
  url: string,
  title?: string,
  description?: string,
  providedKeywords?: string[],
  analysis: TrendAnalysis,
  trendLabels: string[],          // human-readable labels including [domain], [mechanic], [signal]
  trendLabelsNorm: string[],
  searchTokens: string[],         // normalized/expanded tokens for fast retrieval
  embedding?: number[],           // optional dense vector (if enabled)
  analyzedAt: Date,
  mimeType?: string,
  fileName?: string,
  createdAt: Date,
  updatedAt: Date
}
```

---

## Taxonomy & Signals

- **taxonomy.domain** — broad vertical (e.g., `fashion`, `food`, `tech`).
- **taxonomy.mechanic** — content type (e.g., `showcase`, `tutorial`, `challenge`, `review`, `ai-transformation`, `transition`, `duet/stitch`, `unboxing`).
- **taxonomy.style** — aesthetic/mode (`cinematic`, `montage`, `meme`, etc.).
- **taxonomy.platformFeature** — platform mechanics (`capcut-template`, `duet`, `stitch`, `greenscreen`).
- **signals** — free‑form flags like `ai-image-conversion`, `prompt-gating`, `comment-for-prompt`, `before-after`, `remix`, `asmr`, `grwm`, `tutorial`, `review`.

> **Mechanic rule of thumb**: prefer `ai-transformation` when there is explicit AI conversion evidence (e.g., mentions of Gemini, GPT, Midjourney, Remini, “photo to X”).

---

## Analysis Pipeline

1. **Prompt construction** (`buildAnalysisPrompt`)

   - Enforces a strict JSON schema.
   - Clarifies taxonomy and AI classification rules.

2. **OpenRouter call** (`OpenRouterAnalyzer.analyze`)

   - **Metadata‑only** when `DIRECT_VIDEO_ANALYSIS = false`.
   - **Frame‑aware** when `DIRECT_VIDEO_ANALYSIS = true` (download, `ffmpeg` frames, vision LLM call).
   - Automatic fallback to metadata path on download/ffmpeg errors.

3. **Canonicalization** (`canonicalizeGeneric`)

   - Ensures `canonicalId` present; normalizes and infers standard signals.

4. **Tokenization** (`buildSearchTokensFromAnalysis`)

   - Builds rich `searchTokens` using trend phrases, keywords, taxonomy, signals, and anchored summary terms.

5. **Storage** (`/api/videos/analyze-batch`)

   - Upserts analyzed videos with labels and tokens.

---

## Judge & Trend Matching

### Retrieval

- Primary prefilter by `searchTokens` (normalized variants via `tokenVariants`).
- Fallbacks when needed: distinctive term OR queries over `analysis.keywords`/`hashtags` and `$text` search.

### Mechanic‑Aware Prefilter (critical)

- If **query mechanic** is `showcase`, reject candidates that are `ai-transformation` or contain AI‑conversion signals (`ai-image-conversion`, `gemini`, `prompt-gating`, `comment-for-prompt`, etc.), **unless** an exact _named phenomenon_ matches both sides.

### LLM Judge (`judgeFilter`)

- Thin, deterministic prompt:

  - **KEEP** if a _named phenomenon/meme_ matches (normalized hyphens/spacing), even across domains/mechanics.
  - Else require **high alignment** across canonical phrase/trend phrases **and** mechanics.
  - **Reject** on vague domain overlaps (e.g., both are “fashion” or share “saree” without same phenomenon).
  - Conservative bias: when uncertain, reject.

The judge receives compact payloads (IDs + small summaries + taxonomy + signals) and returns `{ kept_ids, rejected_ids }`.

---

## API Reference

### `GET /health`

Returns service status and analyzer mode.

**Response**

```json
{
  "ok": true,
  "backend": "mock" | "...",
  "directVideo": false
}
```

---

### `GET /api/videos?q=...`

Full‑text search over stored videos (via MongoDB `$text` when defined).

**Response**

```json
{
  "items": [
    /* Video docs (lean) */
  ]
}
```

---

### `POST /api/videos/analyze-batch`

Analyze and upsert a batch of videos.

**Body**

```json
{
  "videos": [
    {
      "url": "https://.../video.mp4",
      "title": "...",
      "description": "...",
      "keywords": ["..."]
    },
    "https://.../another.mp4"
  ],
  "force": false
}
```

**Response**

```json
{
  "items": [
    /* upserted Video docs */
  ]
}
```

---

### `POST /api/recommendations`

Analyze a single query video and return same‑trend recommendations.

**Body**

```json
{
  "url": "https://.../query.mp4",
  "title": "optional",
  "description": "optional",
  "keywords": ["optional"],
  "limit": 12
}
```

**Response (simplified)**

```json
{
  "queryAnalysis": {
    /* TrendAnalysis */
  },
  "related": [
    {
      "score": 1.0,
      "video": {
        /* Video doc */
      }
    }
  ]
}
```

---

## Environment Variables

| Variable                | Default                                  | Description                                      |
| ----------------------- | ---------------------------------------- | ------------------------------------------------ |
| `PORT`                  | `8000`                                   | Express port                                     |
| `MONGODB_URI`           | `mongodb://localhost:27017/video_trends` | Mongo connection                                 |
| `ANALYZER_BACKEND`      | `mock`                                   | Reserved for future multi‑backend support        |
| `DIRECT_VIDEO_ANALYSIS` | `false`                                  | If `true`, download video and send frames to LLM |
| `FRAME_COUNT`           | `8`                                      | Number of frames to extract with ffmpeg          |
| `MAX_CONCURRENCY`       | `3`                                      | pMap concurrency for batch analysis              |
| `OPENROUTER_API_KEY`    | _(required)_                             | OpenRouter API key                               |
| `OPENROUTER_MODEL`      | `anthropic/claude-3.5-sonnet`            | Analyzer LLM model                               |
| `JUDGE_MODEL`           | `openai/gpt-4o-mini`                     | Judge LLM model                                  |

**CORS**: allowed origins are whitelisted in code (`allowedOrigin` array). Update for your environments.

---

## Running Locally

### Prerequisites

- Node.js 18+
- MongoDB (local or remote)
- (Optional) `ffmpeg` in PATH for frame‑aware mode
- OpenRouter API key

### Install & Run

```bash
npm install
cp .env.example .env   # create and fill values
npm run dev            # or: npm run build && npm start
```

### Example `.env`

```
PORT=8000
MONGODB_URI=mongodb://localhost:27017/video_trends
OPENROUTER_API_KEY=sk-or-...
OPENROUTER_MODEL=anthropic/claude-3.5-sonnet
JUDGE_MODEL=openai/gpt-4o-mini
DIRECT_VIDEO_ANALYSIS=false
FRAME_COUNT=8
MAX_CONCURRENCY=3
```

---

## Production Notes

- **Retries**: Analyzer retries on `429` with backoff.
- **Timeouts**: 60–90s HTTP timeouts for OpenRouter calls.
- **FFmpeg**: Ensure it’s installed when `DIRECT_VIDEO_ANALYSIS=true`.
- **Streaming downloads**: `downloadToTemp` streams to a tmp file; cleans up via OS temp lifecycle.
- **Security**: Validate input URLs if exposing publicly; consider egress controls.
- **Logging**: Add structured logging for OpenRouter latency, fail rates, and judge outcomes.

---

## Indexes & Retrieval Quality

Recommended indexes on `Video`:

```js
// Ensure once in a migration/bootstrapping script
Video.createIndexes([
  { key: { searchTokens: 1 } },
  { key: { "analysis.canonicalId": 1 } },
  { key: { updatedAt: -1 } },
  // Optional text index if not already present
  // { key: { title: "text", description: "text", "analysis.keywords": "text", "analysis.hashtags": "text" } }
]);
```

**Token strategy**

- `buildSearchTokensFromAnalysis` expands phrases into hyphenated, nospace, and part tokens; also anchors select summary words.
- `pickDistinctiveTerms` adds recall for sparse sets.

**Embeddings (optional)**

- `embedText` is wired to call OpenRouter embeddings. You can concatenate fields and store the vector in `embedding` for hybrid retrieval.

---

## Extending the System

- **New signals**: add regex in `canonicalizeGeneric` for automatic inference.
- **New mechanics**: extend the prompt rules in `buildAnalysisPrompt` and update judge text accordingly.
- **Platform features**: map more features (e.g., TikTok-specific templates) to `taxonomy.platformFeature`.
- **Hard filters**: add additional prefilters before `judgeFilter` (e.g., language, NSFW safety, brand safety lists).
- **Scoring variants**: Optional hybrid scoring (commented block in code) can be revisited once vectors are available.

---

## Testing

### Unit Tests (suggested)

- **Mechanic separation**: query `showcase` vs candidate `ai-transformation` ⇒ reject.
- **Named phenomenon**: query and candidate share `canonicalId` (e.g., `aura-farming`) ⇒ keep, even if mechanics differ.
- **Taxonomy alignment**: ensure same domain+mechanic pairs are preferred.
- **Fallbacks**: missing tokens ⇒ `$or` regex fallback ⇒ `$text` fallback.

### cURL Examples

Analyze batch:

```bash
curl -X POST http://localhost:8000/api/videos/analyze-batch \
  -H "Content-Type: application/json" \
  -d '{
    "videos": [
      {"url": "https://.../video1.mp4", "title": "Title 1"},
      "https://.../video2.mp4"
    ],
    "force": true
  }'
```

Recommendations:

```bash
curl -X POST http://localhost:8000/api/recommendations \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://.../query.mp4",
    "limit": 12
  }'
```

---

## FAQ

**Q: How do we prevent AI conversions from polluting real fashion showcases?**
A: Mechanic‑aware prefilter rejects `ai-transformation` (or AI signals) when the query is `showcase`, unless the same named phenomenon explicitly matches (e.g., both sides are _AI saree photo transformation_).

**Q: What if OpenRouter returns malformed JSON?**
A: The analyzer wraps calls and expects strict JSON. Consider adding a repair step if your model occasionally emits markdown or commentary.

**Q: Do we need ffmpeg installed?**
A: Only when `DIRECT_VIDEO_ANALYSIS=true`. Otherwise, metadata‑only mode works.

**Q: Can we plug in embeddings for hybrid relevance?**
A: Yes. The `embedText` function is included; store vectors into `embedding` and add cosine similarity at ranking time.

---
