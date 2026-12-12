import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { grant } from "./helpers";
import { initializeSchema, getAiExtraction } from "../src/models/database";
import {
  createExtractionStore,
  extractionHash,
  reuseDays,
  ExtractionStore,
} from "../src/enrich/extraction-reuse";
import { enrichGrants, enrichSingleGrant } from "../src/enrich/ai-enricher";
import type { Grant } from "../src/models/grant";

// 本物のAPIにはつながない。送信内容は create の呼び出しで確かめる
const { create, httpGet } = vi.hoisted(() => ({
  create: vi.fn(),
  httpGet: vi.fn(),
}));
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create };
  },
}));
vi.mock("axios", () => ({ default: { create: () => ({ get: httpGet }) } }));

const START = new Date("2026-12-14T00:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

const BASE = {
  applicable: "可能",
  reason: "全国のNPOが対象",
  targetOrganizations: "子ども食堂の運営団体",
  grantAmount: "50万",
  benefitType: "資金",
  grantPeriod: "1年間",
  applicationDeadline: "不明",
  personnelCosts: "可",
  honorarium: "不明",
  rent: "不可",
  summary: "学習支援活動への助成",
  requiresUnifiedQualification: false,
};

function response(extraction: object = {}, stopReason = "end_turn") {
  return {
    stop_reason: stopReason,
    content: [{ type: "text", text: JSON.stringify({ ...BASE, ...extraction }) }],
    usage: {
      input_tokens: 1000,
      cache_creation_input_tokens: 200,
      cache_read_input_tokens: null,
      output_tokens: 30,
    },
  };
}

const target = (partial: Partial<Grant> = {}): Grant =>
  grant({
    id: "g1",
    name: "テスト助成",
    url: "https://example.org/grant",
    ...partial,
  });

let db: Database.Database;
let log: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;

/** 一括読み取りを1回流す（検索1回分） */
function run(
  grants: Grant[] = [target()],
  opts: {
    text?: string;
    irrelevant?: string[];
    store?: ExtractionStore;
  } = {},
): Promise<Grant[]> {
  return enrichGrants(
    grants,
    { relevant: [], irrelevant: opts.irrelevant ?? [] },
    undefined,
    {
      store: opts.store ?? createExtractionStore(db),
      fetchText: async () => opts.text ?? "募集要項の本文",
    },
  );
}

const logged = (): string => log.mock.calls.map((c) => String(c[0])).join("\n");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  vi.stubEnv("AI_READ_REUSE_DAYS", undefined);
  create.mockReset().mockImplementation(async () => response());
  httpGet.mockReset().mockRejectedValue(new Error("通信しない"));
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  error = vi.spyOn(console, "error").mockImplementation(() => {});
  db = new Database(":memory:");
  initializeSchema(db);
});

afterEach(() => {
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("前回の抽出結果を使う", () => {
  it("同じ文章の2回目はAIを呼ばず、1回目と同じ結果になる", async () => {
    const first = await run();
    const second = await run();
    expect(create).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(second[0].grantAmount).toBe("50万");
  });

  it("本文・名前・助成元が変わるとAIで読み直し、行は上書きする", async () => {
    await run();
    await run([target()], { text: "変わった本文" });
    await run([target({ name: "別の名前" })], { text: "変わった本文" });
    await run([target({ name: "別の名前", organization: "別の財団" })], {
      text: "変わった本文",
    });
    expect(create).toHaveBeenCalledTimes(4);
    expect(db.prepare("SELECT COUNT(*) AS n FROM ai_extractions").get()).toEqual(
      { n: 1 },
    );
  });

  it("モデルが変わるとAIで読み直す", async () => {
    await run();
    vi.stubEnv("CLAUDE_MODEL", "claude-test-model");
    vi.resetModules();
    const changed = await import("../src/enrich/ai-enricher");
    await changed.enrichGrants([target()], undefined, undefined, {
      store: createExtractionStore(db),
      fetchText: async () => "募集要項の本文",
    });
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0].model).toBe("claude-test-model");
  });

  it("👍👎の一覧だけが変わったときはAIを呼ばない", async () => {
    await run([target()], { irrelevant: ["A助成"] });
    await run([target()], { irrelevant: ["A助成", "B助成"] });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("27日ちょうどまでは使い、過ぎるとAIで読み直す", async () => {
    await run();
    vi.setSystemTime(START.getTime() + 27 * DAY);
    await run();
    expect(create).toHaveBeenCalledTimes(1);
    vi.setSystemTime(START.getTime() + 27 * DAY + 1);
    await run();
    expect(create).toHaveBeenCalledTimes(2);
    expect(getAiExtraction(db, "g1")?.readAt).toBe(new Date().toISOString());
  });

  it("AI_READ_REUSE_DAYS=0 なら毎回AIで読む", async () => {
    vi.stubEnv("AI_READ_REUSE_DAYS", "0");
    await run();
    await run();
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("「対象外」は👍の行では要確認で残り、👍を外すと対象外として外れる", async () => {
    create.mockImplementation(async () =>
      response({ applicable: "対象外", reason: "他県限定" }),
    );
    for (let i = 0; i < 2; i++) {
      const liked = await run([target({ humanJudgment: "関係あり" })]);
      expect(liked[0].targetProjects).toContain("【要確認】他県限定");
    }
    expect(await run()).toEqual([]);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("使い回した結果の締切が過ぎていれば「募集中」に上げない", async () => {
    create.mockImplementation(async () =>
      response({ applicationDeadline: "2026年12月20日" }),
    );
    expect((await run())[0].status).toBe("募集中");
    vi.setSystemTime(START.getTime() + 14 * DAY);
    expect((await run())[0].status).toBe("不明");
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe("失敗したとき", () => {
  it.each([
    ["JSONとして読めない", "{こわれた"],
    ["null", "null"],
    ["必要な項目が無い", JSON.stringify({ applicable: "可能" })],
    ["項目の型が違う", JSON.stringify({ ...BASE, grantAmount: 50 })],
    ["決まった値以外", JSON.stringify({ ...BASE, applicable: "たぶん" })],
  ])("保存した行が壊れていたらAIで読み直す（%s）", async (_, broken) => {
    const first = await run();
    db.prepare("UPDATE ai_extractions SET result = ?").run(broken);
    expect(await run()).toEqual(first);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("読み出し・保存・古い行の削除に失敗しても、読み取った結果を使う", async () => {
    const fail = () => {
      throw new Error("DBエラー");
    };
    const result = await run([target()], {
      store: { find: fail, save: fail, prune: fail },
    });
    expect(result[0].grantAmount).toBe("50万");
    expect(warn).toHaveBeenCalledTimes(3);
    expect(error).not.toHaveBeenCalled();
  });

  it("AIの呼び出しに失敗したら保存せず、そのまま掲載して次の回に読む", async () => {
    create.mockRejectedValueOnce(new Error("通信エラー"));
    expect(await run()).toEqual([target()]);
    expect(getAiExtraction(db, "g1")).toBeNull();
    expect((await run())[0].grantAmount).toBe("50万");
  });

  it.each(["max_tokens", "refusal"])(
    "応答が %s で終わったら、JSONが読めても保存しない",
    async (stopReason) => {
      create.mockImplementation(async () => response({}, stopReason));
      expect(await run()).toEqual([target()]);
      expect(getAiExtraction(db, "g1")).toBeNull();
      expect(logged()).toContain("出力 30 トークン"); // 料金はかかるので数える
    },
  );
});

describe("古い行の削除", () => {
  it("一括読み取りの最後に、90日を過ぎた行だけを消す", async () => {
    await run([target({ id: "old" })]);
    vi.setSystemTime(START.getTime() + 1);
    await run([target({ id: "keep" })]);
    vi.setSystemTime(START.getTime() + 90 * DAY + 1);
    await run([]);
    expect(getAiExtraction(db, "old")).toBeNull();
    expect(getAiExtraction(db, "keep")).not.toBeNull();
  });
});

describe("プロンプトキャッシュ", () => {
  it("一括読み取りの system に cache_control が付く", async () => {
    await run([target()], { irrelevant: ["A助成"] });
    const { system } = create.mock.calls[0][0];
    expect(system).toHaveLength(1);
    expect(system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(system[0].text).toContain("助成金調査担当");
    expect(system[0].text).toContain("A助成");
  });

  it("1件だけの読み取りには付かず、毎回AIで読む", async () => {
    httpGet.mockResolvedValue({
      data: `<body>${"募集要項の本文。".repeat(50)}</body>`,
    });
    const enriched = await enrichSingleGrant(target());
    await enrichSingleGrant(target());
    expect(enriched?.grantAmount).toBe("50万");
    expect(create).toHaveBeenCalledTimes(2);
    expect(typeof create.mock.calls[0][0].system).toBe("string");
    expect(JSON.stringify(create.mock.calls)).not.toContain("cache_control");
  });

  it("1件だけの読み取りも、途中で切れた応答は失敗にする", async () => {
    httpGet.mockResolvedValue({
      data: `<body>${"募集要項の本文。".repeat(50)}</body>`,
    });
    create.mockImplementation(async () => response({}, "max_tokens"));
    await expect(enrichSingleGrant(target())).rejects.toThrow("max_tokens");
  });
});

describe("件数と使用量のログ", () => {
  it("使い回した件数・AIで読んだ件数・トークン数の合計を出す", async () => {
    await run([target()]);
    log.mockClear();
    await run([
      target(),
      target({ id: "g2", name: "助成2" }),
      target({ id: "g3", name: "助成3" }),
    ]);
    expect(logged()).toContain(
      "→ 3ページを確認（前回と同じ文章 1件は前回の結果を使用、AIで読み取り 2件）、対象外 0件を除外しました",
    );
    expect(logged()).toContain(
      "→ AIの使用量: 入力 2,000・キャッシュ書き込み 400・キャッシュ読み取り 0・出力 60 トークン",
    );
  });

  it("AIを1回も呼ばなかった回は使用量を出さない", async () => {
    await run();
    log.mockClear();
    await run();
    expect(logged()).toContain("AIで読み取り 0件");
    expect(logged()).not.toContain("AIの使用量");
  });

  it("APIキーが無いときは今までのログのまま、保存もしない", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    await run();
    expect(create).not.toHaveBeenCalled();
    expect(logged()).toContain(
      "  → 1ページを読み取り、対象外 0件を除外しました",
    );
    expect(logged()).not.toContain("前回の結果を使用");
    expect(getAiExtraction(db, "g1")).toBeNull();
  });
});

describe("extractionHash", () => {
  const input = {
    model: "m",
    systemPrompt: "s",
    schema: { a: 1 },
    userMessage: "u",
  };
  it("どれか1つでも違えば別の値になる", () => {
    const hashes = [
      input,
      { ...input, model: "x" },
      { ...input, systemPrompt: "x" },
      { ...input, schema: { a: 2 } },
      { ...input, userMessage: "x" },
      // 区切りの位置だけが違う入力
      { ...input, model: "ms", systemPrompt: "" },
    ].map(extractionHash);
    expect(new Set(hashes).size).toBe(hashes.length);
    expect(extractionHash({ ...input })).toBe(hashes[0]);
  });
});

describe("reuseDays", () => {
  it.each([
    [undefined, 27],
    ["", 27],
    ["  ", 27],
    ["abc", 27],
    ["-1", 27],
    ["Infinity", 27],
    ["0", 0],
    ["14", 14],
  ])("%j → %d日", (value, expected) => {
    expect(reuseDays(value)).toBe(expected);
  });
});
