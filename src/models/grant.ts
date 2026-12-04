/**
 * 助成金・補助金のデータモデル
 */

/** 対象地域 */
export type Region = "全国" | "愛知県" | "長久手市";

/** 経費の利用可否 */
export type Eligibility = "可" | "不可" | "要確認" | "不明";

/**
 * 助成金の募集状態
 * - 募集中: 締切が確認でき、まだ過ぎていない（今応募できる）
 * - 募集前: 昨年度までに募集実績があり、新年度分が未発表（例年時期を expectedPeriod に表示）
 * - 募集終了: 締切が過ぎた（レポートには表示しない）
 * - 不明: 状態を読み取れなかった（要確認として表示）
 */
export type GrantStatus = "募集中" | "募集前" | "募集終了" | "不明";

/**
 * 助成の種別
 * - 資金: 金銭の助成
 * - 物品: 食材・ギフトコード・商品券・物品寄贈など現物支給
 * - 資金＋物品: 両方
 * - その他: 表彰・人材派遣など上記以外
 */
export type BenefitType = "資金" | "物品" | "資金＋物品" | "その他" | "不明";

/**
 * 人間の判定（レポートの👍👎ボタン）
 * - 関係あり: AIの対象外判断で消えなくなり、毎週公式ページをチェックして募集開始を検知
 * - 関係ない: 以後レポートに表示しない（下部の折りたたみから戻せる）
 * - ''（空）: 未判定
 */
export type HumanJudgment = "" | "関係あり" | "関係ない";

/** 助成金・補助金の情報 */
export interface Grant {
  /** 一意なID（ソース名_ハッシュ） */
  id: string;

  /** 助成金・補助金名 */
  name: string;

  /** 助成元の団体・機関名 */
  organization: string;

  /** 対象地域 */
  region: Region;

  /** 対象事業の説明 */
  targetProjects: string;

  /** 助成額（テキスト表記） */
  grantAmount: string;

  /** 助成期間 */
  grantPeriod: string;

  /** 申し込み締切 */
  applicationDeadline: string;

  /**
   * 例年の募集時期（募集前のときに表示する予告情報）
   * 例:「例年6〜7月頃（昨年実績: 2025/6/1〜7/9）」。情報がなければ空文字。
   */
  expectedPeriod: string;

  /** 人件費に使えるか */
  personnelCosts: Eligibility;

  /** 謝金に使えるか */
  honorarium: Eligibility;

  /** 家賃に使えるか */
  rent: Eligibility;

  /** 助成の種別（資金/物品など） */
  benefitType: BenefitType;

  /** 募集状態 */
  status: GrantStatus;

  /** 情報のURL */
  url: string;

  /** データソース名 */
  source: string;

  /** 最終更新日（ISO形式） */
  lastUpdated: string;

  /**
   * 人間が書いたメモ（調べて分かったこと）。
   * 再検索・AI読み取りでは一切上書きされない。
   */
  memo: string;

  /**
   * 人間が登録した募集要項のURL（PDF可）。
   * 設定されていればAI読み取りはこちらを優先して読む。再検索で消えない。
   */
  manualUrl: string;

  /**
   * 人間の判定（関係あり/関係ない）。memo・manualUrl と同じ人間の入力で、
   * 再検索・AI読み取りでは一切上書きされない。
   */
  humanJudgment: HumanJudgment;

  /**
   * 別名一覧。この行（プログラム）と同一と判定された他の行の名前・助成元・元id。
   * 次回以降の検索では、ここに一致する候補はAIを呼ばずにこの行の回として扱う。
   */
  aliases: GrantAlias[];
}

/** 同一と判定された行の記録（別名一覧の要素） */
export interface GrantAlias {
  name: string;
  organization: string;
  /** 情報源が付けた元の id */
  id: string;
}

/** スクレイパーの設定 */
export interface ScraperConfig {
  /** スクレイパー名 */
  name: string;

  /** 対象URL */
  urls: string[];

  /** 対象地域 */
  region: Region;

  /** 有効/無効 */
  enabled: boolean;
}

/** 検索キーワード */
export const SEARCH_KEYWORDS = [
  "子育て支援",
  "子ども食堂",
  "子供食堂",
  "こども食堂",
  "児童",
  "子ども",
  "子育て",
  "外国人支援",
  "外国にルーツ",
  "多文化共生",
  "居場所づくり",
  "学習支援",
  "フードパントリー",
  "子どもの貧困",
];

/**
 * 発掘用の拡張キーワード：SEARCH_KEYWORDS に加えて関連分野の判定に使う
 * （CANPAN・しみせん等、一覧型ソースの絞り込みで共通利用）
 * ※「フードバンク」は当団体の活動外のため入れない（パントリーはやるがバンクはやらない）
 */
export const DISCOVERY_KEYWORDS = [
  "移民",
  "難民",
  "ひとり親",
  "母子",
  "貧困",
  "孤立",
  "孤独",
  "孤育て",
  "産前産後",
  "食支援",
  "食育",
  "フードドライブ",
  "教育支援",
  "奨学",
  "子どもの居場所",
  "こども",
  "青少年",
  "不登校",
  "フリースクール",
  "体験格差",
  "体験活動",
  "多世代交流",
  "プレーパーク",
  "ヤングケアラー",
  "防災",
  "減災",
];

/**
 * 除外キーワード：対象がこれらに限定される助成金は掲載しない
 * （当団体の活動分野外。被災地・災害支援は行わない方針）
 */
export const EXCLUDE_KEYWORDS = ["被災", "震災", "災害", "復興", "被災地"];

/**
 * 除外キーワードに当たっても、これらを含めば除外しない
 * （平時に災害に備えるための助成は対象。docs/2026-12-04-bosai-grants-design.md）
 */
export const EXCLUDE_EXCEPTION_KEYWORDS = ["防災", "減災", "備え"];

/** 検索対象の事業分野 */
export const TARGET_FIELDS = [
  "子育て支援",
  "子ども食堂・フードパントリー",
  "外国にルーツを持つ人の支援",
  "児童・少年の健全育成",
  "居場所づくり",
  "学習支援",
  "地域福祉",
  "防災（平時の備え）",
];
