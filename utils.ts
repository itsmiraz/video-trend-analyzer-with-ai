import path from "path";
import fs from "fs";
import axios from "axios";
import os from "os";
import { spawn } from "child_process";
import { TrendAnalysis, VideoInput } from "./models";

export function assert(cond: any, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

export function sanitizeStrArray(arr?: any, max = 64): string[] {
  if (!arr) return [];
  const out = Array.isArray(arr) ? arr : [arr];
  return out
    .filter((x) => typeof x === "string")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, max);
}

export function fileExtToMime(ext: string): string | undefined {
  const e = ext.toLowerCase();
  const map: Record<string, string> = {
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".mkv": "video/x-matroska",
    ".avi": "video/x-msvideo",
    ".m4v": "video/x-m4v",
  };
  return map[e];
}

export async function downloadToTemp(
  url: string
): Promise<{ path: string; mimeType?: string; fileName: string }> {
  const fileName =
    path.basename(new URL(url).pathname) || `video-${crypto.randomUUID()}.mp4`;
  const tmpPath = path.join(os.tmpdir(), `${crypto.randomUUID()}-${fileName}`);
  const writer = fs.createWriteStream(tmpPath);
  const resp = await axios.get(url, { responseType: "stream" });
  await new Promise<void>((resolve, reject) => {
    resp?.data.pipe(writer);
    writer.on("finish", () => resolve());
    writer.on("error", reject);
  });
  const mime =
    fileExtToMime(path.extname(fileName)) || resp?.headers["content-type"];
  return { path: tmpPath, mimeType: mime, fileName };
}
export function normalizeToken(s: string) {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Simple bounded concurrency pMap
export async function pMap<T, R>(
  items: T[],
  mapper: (item: T, idx: number) => Promise<R>,
  concurrency = 3
): Promise<R[]> {
  const ret: R[] = new Array(items.length);
  let i = 0;
  let inFlight = 0;
  let resolveAll: (value: R[]) => void;
  const done = new Promise<R[]>((res) => (resolveAll = res));
  const next = () => {
    if (i >= items.length && inFlight === 0) return resolveAll(ret);
    while (inFlight < concurrency && i < items.length) {
      const idx = i++;
      inFlight++;
      Promise.resolve(mapper(items[idx], idx))
        .then((val) => {
          ret[idx] = val;
        })
        .catch((err) => {
          throw err;
        })
        .finally(() => {
          inFlight--;
          next();
        });
    }
  };
  next();
  return done;
}

export function jaccardSimilarity(a: string[], b: string[]): number {
  const A = new Set(a.map((s) => s.toLowerCase()));
  const B = new Set(b.map((s) => s.toLowerCase()));
  let inter = 0;
  A.forEach((x) => {
    if (B.has(x)) inter++;
  });
  const union = new Set([...A, ...B]).size;
  return union === 0 ? 0 : inter / union;
}
// utils.ts

export function tokenVariants(s: string): string[] {
  if (!s) return [];
  const raw = s.toLowerCase().trim();

  // normalize separators
  const hyph = raw.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const nosp = raw.replace(/[^a-z0-9]+/g, ""); // no separators
  const parts = hyph.split("-").filter(Boolean);

  const out = new Set<string>();
  if (hyph) out.add(hyph); // aura-farming
  if (nosp) out.add(nosp); // aurafarming

  // all parts (aura, farming)
  for (const p of parts) if (p.length >= 3) out.add(p);

  // 2-gram joins and 3-gram joins (aurafarming, icebucketchallenge)
  if (parts.length >= 2) out.add(parts.join(""));
  return Array.from(out);
}

export async function extractFrames(
  inputPath: string,
  count = 8
): Promise<string[]> {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vframes-"));
  const outPattern = path.join(outDir, "frame-%02d.jpg");
  await new Promise<void>((resolve, reject) => {
    const ff = spawn(
      "ffmpeg",
      [
        "-y",
        "-i",
        inputPath,
        "-vf",
        `fps=1,scale=768:-1`,
        "-vframes",
        String(count),
        outPattern,
      ],
      { stdio: "ignore" }
    );
    ff.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error("ffmpeg exit " + code))
    );
  });
  return fs
    .readdirSync(outDir)
    .filter((f) => f.endsWith(".jpg"))
    .map((f) => path.join(outDir, f));
}
export function escapeRegex(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function buildAnalysisPrompt(meta: VideoInput): string {
  const lines: string[] = [];
  lines.push(
    "You are a precise short-video analyst. If the video is not directly accessible, infer from metadata/filename. Return STRICT JSON ONLY."
  );
  lines.push(`Output JSON (no markdown):
{
  "summary": string,                       // <= 60 words
  "primaryTrend": string,                  // specific human-readable phrase (e.g., "street food taste test", "retro outfit transition")
  "subTrends": string[],                   // 1-4 additional specific phrases
  "language": string,
  "entities": string[],
  "actions": string[],
  "locations": string[],
  "keywords": string[],                    // 6–20
  "hashtags": string[],                    // 4–10 without '#'
  "confidence": number,

  "trendPhrases": string[],                // 1–3 most specific phrases (top-1 is the canonical)
  "taxonomy": { "domain"?: string, "mechanic"?: string, "style"?: string, "platformFeature"?: string },
  "signals": string[],                     // generic flags like "comment-for-prompt","capcut-template","duet","stitch","greenscreen","asmr","grwm","unboxing","before-after","remix","transition","tutorial","review"
  "canonicalId": string,                   // slug of the top trend phrase
  "safety": { "nsfw": boolean, "violence": boolean, "minors": boolean }
}
Rules:
- Prefer specific phrases over vague categories ("street food taste test" > "food").
- taxonomy.domain is a broad category (fashion, food, travel, music, dance, fitness, tech, finance, beauty, comedy, education, etc.).
 - taxonomy.mechanic describes the content type (challenge, tutorial, review, vlog, transition, duet/stitch, meme, unboxing, haul, before/after, POV, ASMR, timelapse, etc.). If the content depicts AI-generated conversions (e.g., text mentions "Gemini", "GPTs", "Midjourney", "Remini", "Leonardo", "AI outfit", "photo to saree"), set mechanic = "ai-transformation" (not "transition").
 - If AI conversion is present, set primaryTrend to a specific AI phrase, e.g., "AI saree photo conversion (Gemini)". Include subTrends/trendPhrases like "gemini saree converter", "ai saree photo conversion".
 - If the caption or on-screen text asks users to comment to get the AI prompt/settings, include signals: ["ai-image-conversion","gemini","prompt-gating","comment-for-prompt"].
- taxonomy.style is aesthetic/mode (retro, cinematic, montage, aesthetic, meme, parody, etc.).
- Prefer AI conversion over generic fashion transitions if both are plausible. If AI terms are detected in title/filename/description or visible text, classify as AI (ai-transformation).
- taxonomy.platformFeature covers platform/template features (CapCut template, Remix, Stitch, Green Screen).
- signals is a free list; include any signals you can infer from title/desc/filename/hashtags.
- canonicalId = slug of trendPhrases[0] (lowercase, alnum+dash).
- Return ONLY valid JSON; no extra text.`);
  lines.push(`Additional rules:
- If a named phenomenon/meme/challenge is apparent in summary/keywords/hashtags (e.g., "aura farming", "ice bucket challenge", "griddy"), set trendPhrases[0] to that exact phrase and canonicalId to its slug (e.g., "aura-farming").
- Normalize spacing/hyphens/aliases (e.g., "aura farming" == "aura-farming" == "aurafarming").
- Keep the summary focused on the trend & mechanic (what is happening), not generic videography.`);

  if (meta.title) lines.push(`Title: ${meta.title}`);
  if (meta.description) lines.push(`Description: ${meta.description}`);
  if (meta.keywords?.length)
    lines.push(`Provided Keywords: ${meta.keywords.join(", ")}`);
  lines.push(`Filename: ${safeFilenameFromUrl(meta.url)}`);

  return lines.join("\n\n");
}

function safeFilenameFromUrl(u: string) {
  try {
    return new URL(u).pathname.split("/").pop() || "";
  } catch {
    return "";
  }
}

// utils.ts
export function canonicalizeGeneric(
  meta: VideoInput,
  a: TrendAnalysis
): TrendAnalysis {
  const out: TrendAnalysis = { ...a };

  // ensure canonicalId & primaryTrend
  const top = (a.trendPhrases && a.trendPhrases[0]) || a.primaryTrend || "";
  out.canonicalId = normalizeToken(top);
  if (!out.primaryTrend) out.primaryTrend = top;

  // minimal universal signals from available text
  const text = [
    meta.title || "",
    meta.description || "",
    meta.url || "",
    ...(a.keywords || []),
    ...(a.hashtags || []),
    ...(a.entities || []),
    a.summary || "",
    a.primaryTrend || "",
    ...(a.subTrends || []),
  ]
    .join(" ")
    .toLowerCase();

  const push = (sig: string) => {
    out.signals = Array.from(new Set([...(out.signals || []), sig]));
  };

  if (
    /\b(comment|type|dm|drop)\s+(for|to|get)\s+(prompt|preset|settings)\b/i.test(
      text
    )
  )
    push("comment-for-prompt");
  if (/\bcap\s*cut\b/i.test(text)) push("capcut-template");
  if (/\bduet\b/i.test(text)) push("duet");
  if (/\bstitch\b/i.test(text)) push("stitch");
  if (/\bgreen\s*screen\b/i.test(text)) push("greenscreen");
  if (/\basmr\b/i.test(text)) push("asmr");
  if (/\bgrwm\b/i.test(text)) push("grwm");
  if (/\bunbox(ing)?\b/i.test(text)) push("unboxing");
  if (/\bbefore\s*\/?\s*after\b/i.test(text)) push("before-after");
  if (/\b(remix|template)\b/i.test(text)) push("remix");
  if (/\btutorial\b/i.test(text)) push("tutorial");
  if (/\breview\b/i.test(text)) push("review");
  if (/\btransition\b/i.test(text)) push("transition");
  if (/\bvlog\b/i.test(text)) push("vlog");
  if (/\bchallenge\b/i.test(text)) push("challenge");

  return out;
}
// utils.ts
// utils.ts
const STOP = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "with",
  "from",
  "into",
  "across",
  "for",
  "to",
  "of",
  "in",
  "on",
  "by",
  "at",
  "as",
  "is",
  "are",
  "this",
  "that",
  "these",
  "those",
  "what",
  "which",
  "who",
  "whom",
  "video",
  "reel",
  "clip",
  "short",
  "trend",
  "trending",
  "viral",
  "looks",
  "different",
  "very",
  "more",
  "most",
  "such",
  "also",
  "just",
  "like",
  "beautiful",
  "amazing",
  "incredible",
  "awesome",
  "featuring",
  "feature",
  "features",
  "moment",
  "moments",
  "scene",
  "scenes",
  "showcase",
  "showcasing",
  "display",
  "displaying",
  "model",
  "modeling",
  "style",
  "styled",
  "styles",
  "professional",
  "professionally",
  "videography",
  "cinematic",
  "footage",
  "shot",
  "camera",
  "creator",
  "account",
  "page",
  "visit",
  "watch",
  "follow",
  "subscribe",
  "share",
  "comment",
  "dm",
  "link",
  "bio",
]);

export function buildSearchTokensFromAnalysis(a: TrendAnalysis): string[] {
  const base: string[] = [
    a.primaryTrend || "",
    a.canonicalId || "",
    ...(a.trendPhrases || []),
    ...(a.subTrends || []),
    ...(a.keywords || []),
    ...(a.hashtags || []).map((h) => h.replace(/^#/, "")),
    a.taxonomy?.domain || "",
    a.taxonomy?.mechanic || "",
    a.taxonomy?.style || "",
    a.taxonomy?.platformFeature || "",
    ...(a.signals || []),
  ].filter(Boolean);

  // turn each base string into multiple sticky variants
  const v1 = base.flatMap(tokenVariants);

  // anchored summary words: only include summary words that also appear in keywords/subTrends/trendPhrases
  const anchors = new Set([
    ...(a.keywords || []).map((x) => x.toLowerCase()),
    ...(a.subTrends || []).map((x) => x.toLowerCase()),
    ...(a.trendPhrases || []).map((x) => x.toLowerCase()),
  ]);
  const summaryAnchored = (a.summary || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/g)
    .filter((w) => w.length >= 4 && !STOP.has(w) && anchors.has(w))
    .slice(0, 12)
    .flatMap(tokenVariants);

  // dedupe and keep
  return Array.from(new Set([...v1, ...summaryAnchored])).filter(Boolean);
}

export function pickDistinctiveTerms(a: TrendAnalysis): string[] {
  const raw = [
    ...(a.trendPhrases || []),
    ...(a.keywords || []),
    ...(a.hashtags || []).map((h) => h.replace(/^#/, "")),
  ].map((s) => s.toLowerCase());

  const seen = new Set<string>();
  const keep: string[] = [];
  for (const s of raw) {
    const parts = s.split(/[^a-z0-9]+/g).filter(Boolean);
    for (const p of parts) {
      if (p.length >= 4 && !STOP.has(p) && !seen.has(p)) {
        seen.add(p);
        keep.push(p);
      }
    }
  }
  // top few is enough
  return keep.slice(0, 6);
}
