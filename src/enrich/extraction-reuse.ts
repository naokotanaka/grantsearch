import { createHash } from "crypto";
import type Database from "better-sqlite3";
import type Anthropic from "@anthropic-ai/sdk";
import {
  deleteAiExtractionsBefore,
  getAiExtraction,
  saveAiExtraction,
} from "../models/database";

/**
 * 公式ページのAI読み取りの料金を下げるための補助
 *
 * 前回と同じ文章のページはAIに読ませず、前回の抽出結果を使う。
 * 設計は docs/2026-12-13-ai-read-reuse-design.md。
 */

/**
 * 前回の結果を使う日数の既定値。週1回の検索で、4週間に1回読み直す
 * （28日にすると、検索の開始時刻の数分の差で4週目か5週目かが変わる）。
 */
const DEFAULT_REUSE_DAYS = 27;
/** これより前に読んだ行は消す（1回しか現れない助成金の行がたまり続けないように） */
const KEEP_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 前回の結果を使う日数。0 なら使わない。読めない値・負の値は既定値にする */
export function reuseDays(
  value: string | undefined = process.env.AI_READ_REUSE_DAYS,
): number {
  if (!value?.trim()) return DEFAULT_REUSE_DAYS;
  const days = Number(value);
  return Number.isFinite(days) && days >= 0 ? days : DEFAULT_REUSE_DAYS;
}

/** AIに渡す内容のうち、変わったら読み直すもの */
export interface ExtractionInput {
  model: string;
  /** 👍👎の一覧は含めない（毎週変わり、ほぼ全件の読み直しになるため） */
  systemPrompt: string;
  schema: unknown;
  userMessage: string;
}

/** AIに渡す内容のハッシュ（区切りの位置が違う入力が同じ値にならないよう、配列のJSONから作る） */
export function extractionHash(input: ExtractionInput): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.model,
        input.systemPrompt,
        input.schema,
        input.userMessage,
      ]),
    )
    .digest("hex");
}

/** 抽出結果（JSON文字列）の保存先 */
export interface ExtractionStore {
  /** 同じ内容を期限内に読んだ結果。無ければ null */
  find(grantId: string, inputHash: string): string | null;
  save(grantId: string, inputHash: string, result: string): void;
  /** 古い行を消す */
  prune(): void;
}

/** DB（ai_extractions）を使う保存先 */
export function createExtractionStore(
  db: Database.Database,
  now: () => Date = () => new Date(),
): ExtractionStore {
  const days = reuseDays();
  return {
    find(grantId, inputHash) {
      if (days === 0) return null;
      const row = getAiExtraction(db, grantId);
      if (!row || row.inputHash !== inputHash) return null;
      const age = now().getTime() - new Date(row.readAt).getTime();
      return age <= days * DAY_MS ? row.result : null;
    },
    save(grantId, inputHash, result) {
      saveAiExtraction(db, {
        grantId,
        inputHash,
        result,
        readAt: now().toISOString(),
      });
    },
    prune() {
      // 使う日数を90日より長くしたときは、まだ使う行を消さない
      const keepMs = Math.max(KEEP_DAYS, days) * DAY_MS;
      deleteAiExtractionsBefore(
        db,
        new Date(now().getTime() - keepMs).toISOString(),
      );
    },
  };
}

/** 抽出結果のスキーマのうち、保存した結果の確認に使う部分 */
interface ResultSchema {
  required: readonly string[];
  properties: Record<string, { type: string; enum?: readonly string[] }>;
}

/** 保存した結果を読む。JSONとして読めない・項目が足りない・値がおかしいときは null */
function parseSaved<T>(json: string, schema: ResultSchema): T | null {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const valid = schema.required.every((key) => {
    const rule = schema.properties[key];
    const item = record[key];
    return (
      typeof item === rule.type &&
      (!rule.enum || rule.enum.includes(item as string))
    );
  });
  return valid ? (value as T) : null;
}

/** 一括読み取り1回分の件数とトークン数 */
export class ReadStats {
  /** 前回の結果を使った件数 */
  reused = 0;
  /** AIを呼んだ件数（失敗も含む） */
  aiReads = 0;
  private input = 0;
  private cacheWrite = 0;
  private cacheRead = 0;
  private output = 0;

  addUsage(usage: Anthropic.Usage): void {
    this.input += usage.input_tokens;
    this.cacheWrite += usage.cache_creation_input_tokens ?? 0;
    this.cacheRead += usage.cache_read_input_tokens ?? 0;
    this.output += usage.output_tokens;
  }

  /** 使用量のログの1行 */
  usageLine(): string {
    const n = (value: number) => value.toLocaleString("ja-JP");
    return `  → AIの使用量: 入力 ${n(this.input)}・キャッシュ書き込み ${n(this.cacheWrite)}・キャッシュ読み取り ${n(this.cacheRead)}・出力 ${n(this.output)} トークン`;
  }
}

/** 保存先の失敗で検索を止めない。警告を出して続ける */
function tryStore<T>(label: string, action: () => T): T | null {
  try {
    return action();
  } catch (error) {
    console.warn(
      `  ⚠ ${label}に失敗: ${error instanceof Error ? error.message : error}`,
    );
    return null;
  }
}

/**
 * 前回の結果があればそれを返し、無ければAIで読んで保存する。
 * 返した値は呼び出し側が書き換えることがあるため、保存は返す前に文字列で行い、
 * 使うときは毎回新しく読み出す。
 */
export async function reuseOrRead<T>(options: {
  store?: ExtractionStore;
  grantId: string;
  inputHash: string;
  schema: ResultSchema;
  stats: ReadStats;
  read: () => Promise<T>;
}): Promise<T> {
  const { store, grantId, inputHash, schema, stats, read } = options;
  if (store) {
    const saved = tryStore("前回の読み取り結果の読み出し", () =>
      store.find(grantId, inputHash),
    );
    const previous = saved ? parseSaved<T>(saved, schema) : null;
    if (previous) {
      stats.reused++;
      return previous;
    }
  }

  stats.aiReads++;
  const result = await read();
  if (store) {
    tryStore("読み取り結果の保存", () =>
      store.save(grantId, inputHash, JSON.stringify(result)),
    );
  }
  return result;
}

/** 古い行を消す（失敗しても続ける） */
export function pruneStore(store?: ExtractionStore): void {
  if (store) tryStore("古い読み取り結果の削除", () => store.prune());
}
