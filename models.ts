import mongoose, { Model, Schema, Document as MDoc } from "mongoose";
export interface AnalyzeResult {
  analysis: TrendAnalysis;
  mimeType?: string;
  fileName?: string;
  durationSec?: number;
}

export interface VideoInput {
  url: string;
  title?: string;
  description?: string;
  keywords?: string[];
}

export interface IAnalyzer {
  analyze(meta: VideoInput): Promise<AnalyzeResult>;
}

// ---------- Types ----------
export interface TrendAnalysis {
  summary: string;
  primaryTrend: string; // e.g., "dance", "cooking", or free-form like "Indonesian boat dance"
  subTrends: string[]; // e.g., ["street dance", "Bali folk"]
  language: string; // ISO 639-1 if known, else name
  entities: string[]; // notable people/brands/things
  actions: string[]; // verbs like "dancing", "cooking nasi goreng"
  locations: string[]; // cities/countries/venues
  keywords: string[]; // SEO-ish keywords
  hashtags: string[]; // suggested hashtags (# removed)
  confidence: number; // 0..1 overall confidence
  safety?: { nsfw?: boolean; violence?: boolean; minors?: boolean };

  trendPhrases?: string[]; // 1–3 specific phrases (e.g., "retro outfit transition", "street food taste test")
  taxonomy?: {
    domain?: string; // fashion | food | travel | music | dance | fitness | tech | finance | etc.
    mechanic?: string; // challenge | tutorial | review | unboxing | transition | vlog | duet/stitch | etc.
    style?: string; // retro | cinematic | POV | ASMR | montage | meme | etc.
    platformFeature?: string; // capcut template | remix | stitch | greenscreen | etc.
  };
  signals?: string[]; // free-form tags detected from text (["comment-for-prompt","duet","greenscreen","capcut-template","asmr","grwm","unboxing",...])
  canonicalId?: string;
}

export interface VideoInput {
  url: string;
  title?: string;
  description?: string;
  keywords?: string[];
}

export interface VideoDoc extends MDoc {
  url: string;
  title?: string;
  description?: string;
  providedKeywords: string[];
  analysis: TrendAnalysis | null;
  trendLabels: string[]; // derived: [primaryTrend, ...subTrends]
  mimeType?: string;
  durationSec?: number;
  fileName?: string;
  analyzedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
  searchTokens: string[]; // normalized tokens for fast matching
  trendLabelsNorm: string[];
}

// ---------- Mongoose Model ----------
const TrendAnalysisSchema = new Schema<TrendAnalysis>(
  {
    summary: { type: String, default: "" },
    primaryTrend: { type: String, default: "" },
    subTrends: { type: [String], default: [] },
    language: { type: String, default: "" },
    entities: { type: [String], default: [] },
    actions: { type: [String], default: [] },
    locations: { type: [String], default: [] },
    keywords: { type: [String], default: [] },
    hashtags: { type: [String], default: [] },
    confidence: { type: Number, default: 0 },

    safety: {
      nsfw: { type: Boolean, default: false },
      violence: { type: Boolean, default: false },
      minors: { type: Boolean, default: false },
    },
    trendPhrases: { type: [String], default: [] },
    taxonomy: {
      domain: String,
      mechanic: String,
      style: String,
      platformFeature: String,
    },
    signals: { type: [String], index: true, default: [] },
    canonicalId: { type: String, index: true },
  },
  { _id: false }
);

const VideoSchema = new Schema<VideoDoc>(
  {
    url: { type: String, required: true, unique: true },
    title: { type: String },
    description: { type: String },
    providedKeywords: { type: [String], default: [] },
    analysis: { type: TrendAnalysisSchema, default: null },
    trendLabels: { type: [String], index: true, default: [] },
    mimeType: { type: String },
    durationSec: { type: Number },
    fileName: { type: String },
    analyzedAt: { type: Date },
    searchTokens: { type: [String], index: true, default: [] },
    trendLabelsNorm: { type: [String], index: true, default: [] },
  },
  { timestamps: true }
);

export const Video: Model<VideoDoc> = mongoose.model<VideoDoc>(
  "Video",
  VideoSchema
);
