/**
 * LINE 友達登録数の日別集計 → 収支表スプレッドシート自動反映
 *
 * 毎朝の cron（JST 10:00）で直近 30 日分を集計し、Apps Script 経由で
 * 「LINE日別_MacBook」「LINE日別_Switch」シートに上書きする。
 * 受注か失注かは登録後に決まるので、前日分だけでなく 30 日分を毎回書き直す。
 *
 * 列 = 「区分_指標」（例: 郵送（菖蒲）_登録 / 郵送（菖蒲）_受注 / 郵送（菖蒲）_失注）
 * - 登録: その日に友だち追加した人数（ステータス不問）
 * - 受注: 現在の対応マークが受注グループに入っている人数
 * - 失注: 登録 − 受注（受注以外の全員）
 *
 * 区分は 1 人が必ずどれか 1 つに入る（上から順に最初に当てはまったもの）。
 * なので 全体 = 郵送（合計） + 店舗持込 + タグなし になる。
 */

import type { Env } from '../index.js';

type Bindings = Env['Bindings'];

/** クロス分析「失注率」の受注グループと同じ対応マーク */
const ORDER_MARKS = new Set([
  'mark_03', 'mark_04', 'mark_05', 'mark_06', 'mark_07', 'mark_08', 'mark_09',
  'mark_14', 'mark_15', 'mark_26', 'mark_27', 'mark_28', 'mark_31',
]);

/** 流入経路の区分。anyOf のタグを1つでも持てば該当（anyOf なし = どれにも当てはまらない人） */
interface Route {
  name: string;
  anyOf?: string[];
}

interface ExportTarget {
  /** Apps Script 側でスプレッドシートを選ぶキー（macbook = スクリプトを置いた収支表） */
  target: 'macbook' | 'switch';
  sheetName: string;
  channelId: (env: Bindings) => string | undefined;
  /** 優先順。1 人は最初に当てはまった区分だけに入る。最後は anyOf なし（残り全員） */
  routes: Route[];
  /** 複数区分の合計列（例: 郵送（合計）） */
  subtotals: { name: string; routes: string[] }[];
}

export const EXPORT_TARGETS: ExportTarget[] = [
  {
    target: 'macbook',
    sheetName: 'LINE日別_MacBook',
    channelId: (env) => env.MACBOOK_LINE_CHANNEL_ID,
    routes: [
      { name: '郵送（菖蒲）', anyOf: ['郵送（菖蒲）'] },
      { name: '郵送（盛岡）', anyOf: ['郵送（盛岡）'] },
      { name: '郵送（大分、岐阜）', anyOf: ['郵送（大分）', '郵送（岐阜）'] },
      { name: '店舗持込', anyOf: ['店舗持込'] },
      { name: '郵送（店舗未選択）', anyOf: ['郵送依頼'] },
      { name: 'タグなし' },
    ],
    subtotals: [
      { name: '郵送（合計）', routes: ['郵送（菖蒲）', '郵送（盛岡）', '郵送（大分、岐阜）', '郵送（店舗未選択）'] },
    ],
  },
  {
    target: 'switch',
    sheetName: 'LINE日別_Switch',
    channelId: (env) => env.SWITCH_LINE_CHANNEL_ID,
    routes: [
      { name: '店舗持込', anyOf: ['店舗持込'] },
      { name: '郵送', anyOf: ['郵送依頼'] },
      { name: 'タグなし' },
    ],
    subtotals: [],
  },
];

const METRICS = ['登録', '受注', '失注'] as const;

interface FriendRow {
  d: string;
  mark: string | null;
  tags: string | null;
}

/** Index of the first route the friend falls into (the last route has no anyOf and catches everyone). */
function classify(tags: Set<string>, routes: Route[]): number {
  const i = routes.findIndex((r) => !r.anyOf || r.anyOf.some((t) => tags.has(t)));
  return i === -1 ? routes.length - 1 : i;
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
  target: Pick<ExportTarget, 'routes' | 'subtotals'>,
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

  const { routes, subtotals } = target;
  // Per day, per route: [登録, 受注]
  const perDay = new Map<string, [number, number][]>();
  for (const d of listDates(from, to)) perDay.set(d, routes.map(() => [0, 0]));

  for (const r of result.results) {
    const day = perDay.get(r.d);
    if (!day) continue;
    const cell = day[classify(new Set(r.tags ? r.tags.split(SEP) : []), routes)];
    cell[0]++;
    if (r.mark && ORDER_MARKS.has(r.mark)) cell[1]++;
  }

  // Columns: 全体, subtotals, each route — each as 登録 / 受注 / 失注 (= 登録 − 受注)
  const groups: { name: string; idx: number[] }[] = [
    { name: '全体', idx: routes.map((_, i) => i) },
    ...subtotals.map((s) => ({ name: s.name, idx: s.routes.map((n) => routes.findIndex((r) => r.name === n)) })),
    ...routes.map((r, i) => ({ name: r.name, idx: [i] })),
  ];
  const headers = groups.flatMap((g) => METRICS.map((m) => `${g.name}_${m}`));
  const rows = [...perDay.entries()].map(([d, day]) => [
    d,
    ...groups.flatMap((g) => {
      const reg = g.idx.reduce((s, i) => s + day[i][0], 0);
      const ord = g.idx.reduce((s, i) => s + day[i][1], 0);
      return [reg, ord, reg - ord];
    }),
  ]);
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

      const { headers, rows } = await buildDailyTable(env.DB, account.id, t, from, to);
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
