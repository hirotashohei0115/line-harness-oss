/**
 * LINE 友達登録数の日別集計 → 収支表スプレッドシート自動反映
 *
 * 毎朝の cron（JST 10:00）で直近 30 日分を集計し、Apps Script 経由で
 * 「LINE日別_MacBook」「LINE日別_Switch」シートに上書きする。
 * 受注か失注かは登録後に決まるので、前日分だけでなく 30 日分を毎回書き直す。
 *
 * 列 = 「区分_指標」（例: 郵送（菖蒲）_登録 / 郵送（菖蒲）_受注 / 郵送（菖蒲）_失注）
 * - 登録: その日に友だち追加した人数（ステータス不問）
 * - 受注 / 失注: 現在の対応マークがそれぞれのグループに入っている人数
 */

import type { Env } from '../index.js';

type Bindings = Env['Bindings'];

/** クロス分析「失注率」の受注グループと同じ対応マーク */
const ORDER_MARKS = new Set([
  'mark_03', 'mark_04', 'mark_05', 'mark_06', 'mark_07', 'mark_08', 'mark_09',
  'mark_14', 'mark_15', 'mark_26', 'mark_27', 'mark_28', 'mark_31',
]);

/** クロス分析「失注率」の失注グループと同じ対応マーク（mark_01 アクションなし を含む） */
const LOST_MARKS = new Set([
  'mark_01', 'mark_02', 'mark_10', 'mark_11', 'mark_12', 'mark_13', 'mark_16',
  'mark_17', 'mark_18', 'mark_19', 'mark_20', 'mark_21', 'mark_22', 'mark_23',
  'mark_24', 'mark_25', 'mark_29', 'mark_30',
]);

/** 区分の定義。anyOf のタグを1つでも持ち、noneOf のタグを1つも持たない人 */
interface Segment {
  name: string;
  anyOf?: string[];
  noneOf?: string[];
}

interface ExportTarget {
  /** Apps Script 側でスプレッドシートを選ぶキー（macbook = スクリプトを置いた収支表） */
  target: 'macbook' | 'switch';
  sheetName: string;
  channelId: (env: Bindings) => string | undefined;
  segments: Segment[];
}

const MACBOOK_MAIL_STORES = ['郵送（菖蒲）', '郵送（盛岡）', '郵送（大分）', '郵送（岐阜）'];

export const EXPORT_TARGETS: ExportTarget[] = [
  {
    target: 'macbook',
    sheetName: 'LINE日別_MacBook',
    channelId: (env) => env.MACBOOK_LINE_CHANNEL_ID,
    segments: [
      { name: '全体' },
      { name: '郵送（菖蒲）', anyOf: ['郵送（菖蒲）'] },
      { name: '郵送（盛岡）', anyOf: ['郵送（盛岡）'] },
      { name: '郵送（大分、岐阜）', anyOf: ['郵送（大分）', '郵送（岐阜）'] },
      { name: '郵送（店舗未選択）', anyOf: ['郵送依頼'], noneOf: MACBOOK_MAIL_STORES },
      { name: '店舗持込', anyOf: ['店舗持込'] },
      { name: 'タグなし', anyOf: ['タグなし'] },
    ],
  },
  {
    target: 'switch',
    sheetName: 'LINE日別_Switch',
    channelId: (env) => env.SWITCH_LINE_CHANNEL_ID,
    segments: [
      { name: '全体' },
      { name: '店舗持込', anyOf: ['店舗持込'] },
      { name: '郵送', anyOf: ['郵送依頼'] },
      { name: 'タグなし', noneOf: ['店舗持込', '郵送依頼'] },
    ],
  },
];

const METRICS = ['登録', '受注', '失注'] as const;

interface FriendRow {
  d: string;
  mark: string | null;
  tags: string | null;
}

function matchesSegment(tags: Set<string>, seg: Segment): boolean {
  if (seg.anyOf && !seg.anyOf.some((t) => tags.has(t))) return false;
  if (seg.noneOf && seg.noneOf.some((t) => tags.has(t))) return false;
  return true;
}

function matchesMetric(mark: string | null, metric: (typeof METRICS)[number]): boolean {
  if (metric === '登録') return true;
  if (!mark) return false;
  return metric === '受注' ? ORDER_MARKS.has(mark) : LOST_MARKS.has(mark);
}

/** YYYY-MM-DD of today in JST */
export function todayJst(): string {
  return new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  return new Date(new Date(`${date}T00:00:00Z`).getTime() + days * 86400000).toISOString().slice(0, 10);
}

function listDates(from: string, to: string): string[] {
  const dates: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
  return dates;
}

/** Build the daily table (headers + rows) for one LINE account. created_at is stored in JST. */
export async function buildDailyTable(
  db: D1Database,
  lineAccountId: string,
  segments: Segment[],
  from: string,
  to: string,
): Promise<{ headers: string[]; rows: (string | number)[][] }> {
  const SEP = '\u001f';
  const result = await db
    .prepare(
      `SELECT substr(f.created_at, 1, 10) AS d, f.contact_mark_id AS mark,
              (SELECT group_concat(t.name, char(31)) FROM friend_tags ft JOIN tags t ON t.id = ft.tag_id
               WHERE ft.friend_id = f.id) AS tags
       FROM friends f
       WHERE f.line_account_id = ? AND f.created_at >= ? AND f.created_at <= ?`,
    )
    .bind(lineAccountId, `${from}T00:00:00`, `${to}T23:59:59.999`)
    .all<FriendRow>();

  const headers = segments.flatMap((s) => METRICS.map((m) => `${s.name}_${m}`));
  const counts = new Map<string, number[]>();
  for (const d of listDates(from, to)) counts.set(d, new Array(headers.length).fill(0));

  for (const r of result.results) {
    const row = counts.get(r.d);
    if (!row) continue;
    const tags = new Set(r.tags ? r.tags.split(SEP) : []);
    segments.forEach((seg, si) => {
      if (!matchesSegment(tags, seg)) return;
      METRICS.forEach((m, mi) => {
        if (matchesMetric(r.mark, m)) row[si * METRICS.length + mi]++;
      });
    });
  }

  const rows = [...counts.entries()].map(([d, values]) => [d, ...values]);
  return { headers, rows };
}

export interface ExportResult {
  sheetName: string;
  ok: boolean;
  days?: number;
  error?: string;
}

/** Aggregate every target for [from, to] and post it to the Apps Script web app. */
export async function exportLineDaily(env: Bindings, from: string, to: string): Promise<ExportResult[]> {
  const url = env.SHEETS_WEBHOOK_URL;
  const secret = env.SHEETS_WEBHOOK_SECRET;
  if (!url || !secret) {
    return [{ sheetName: '-', ok: false, error: 'SHEETS_WEBHOOK_URL / SHEETS_WEBHOOK_SECRET が未設定です' }];
  }

  const results: ExportResult[] = [];
  for (const t of EXPORT_TARGETS) {
    try {
      const channelId = t.channelId(env);
      const account = channelId
        ? await env.DB.prepare('SELECT id FROM line_accounts WHERE channel_id = ?').bind(channelId).first<{ id: string }>()
        : null;
      if (!account) {
        results.push({ sheetName: t.sheetName, ok: false, error: `LINE アカウントが見つかりません (channel_id=${channelId ?? '未設定'})` });
        continue;
      }

      const { headers, rows } = await buildDailyTable(env.DB, account.id, t.segments, from, to);
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret, target: t.target, sheetName: t.sheetName, headers, rows }),
      });
      const text = await res.text();
      let gas: { ok?: boolean; error?: string } = {};
      try { gas = JSON.parse(text); } catch { /* non-JSON (e.g. Google login page) */ }
      if (!res.ok || !gas.ok) {
        console.error(`line-daily-export ${t.sheetName} GAS error:`, res.status, text.slice(0, 500));
        results.push({ sheetName: t.sheetName, ok: false, error: gas.error ?? `HTTP ${res.status}` });
        continue;
      }
      results.push({ sheetName: t.sheetName, ok: true, days: rows.length });
    } catch (err) {
      console.error(`line-daily-export ${t.sheetName} error:`, err);
      results.push({ sheetName: t.sheetName, ok: false, error: String(err) });
    }
  }
  return results;
}

/** cron 用: 今日を含む直近 30 日分を書き直す */
export async function runDailyLineExport(env: Bindings): Promise<void> {
  const to = todayJst();
  const from = addDays(to, -29);
  const results = await exportLineDaily(env, from, to);
  for (const r of results) {
    if (!r.ok) console.error(`line-daily-export failed: ${r.sheetName}: ${r.error}`);
  }
}
