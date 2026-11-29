import { Hono } from 'hono';
import type { Env } from '../index.js';
import { addDays, exportLineDaily, todayJst } from '../services/line-daily-export.js';

type AxisType = 'tag' | 'contact_mark';

interface AxisGroup {
  id: string;
  name: string;
  itemIds: string[];
}

interface AxisConfig {
  type: AxisType;
  itemIds?: string[];
  groups?: AxisGroup[];
}

interface RunRequest {
  name?: string;
  period?: { from?: string; to?: string };
  axis1: AxisConfig;
  axis2: AxisConfig;
}

interface CrossAnalysisRow {
  id: string;
  name: string;
  axis1_label: string;
  axis2_label: string;
  axis1_groups: string; // JSON: AxisConfig
  axis2_groups: string; // JSON: AxisConfig
  period_from: string | null;
  period_to: string | null;
  created_at: string;
  updated_at: string;
}

const crossAnalysisRoutes = new Hono<Env>();

const TYPE_LABEL: Record<AxisType, string> = {
  tag: 'タグ',
  contact_mark: '対応マーク',
};

/**
 * Convert an AxisConfig to a list of AxisGroup[].
 * - If config.groups is present and non-empty, use it directly.
 * - Otherwise fall back to legacy itemIds[] format: each itemId becomes its own group.
 */
function configToGroups(config: AxisConfig): AxisGroup[] {
  if (config.groups && config.groups.length > 0) {
    return config.groups;
  }
  // Legacy: each itemId is its own group
  return (config.itemIds ?? []).map((id) => ({ id, name: id, itemIds: [id] }));
}

function serializeDefinition(row: CrossAnalysisRow) {
  let axis1: AxisConfig = { type: 'tag', itemIds: [] };
  let axis2: AxisConfig = { type: 'contact_mark', itemIds: [] };
  try { axis1 = JSON.parse(row.axis1_groups) as AxisConfig; } catch { /* legacy */ }
  try { axis2 = JSON.parse(row.axis2_groups) as AxisConfig; } catch { /* legacy */ }

  const axis1Groups = configToGroups(axis1);
  const axis2Groups = configToGroups(axis2);

  return {
    id: row.id,
    name: row.name,
    axis1Type: axis1.type ?? 'tag',
    axis1ItemIds: axis1Groups.flatMap((g) => g.itemIds),
    axis1Groups,
    axis2Type: axis2.type ?? 'contact_mark',
    axis2ItemIds: axis2Groups.flatMap((g) => g.itemIds),
    axis2Groups,
    periodFrom: row.period_from ?? null,
    periodTo: row.period_to ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function buildItemCondition(type: AxisType, itemId: string): { sql: string; params: unknown[] } {
  if (type === 'tag') {
    return {
      sql: `EXISTS (SELECT 1 FROM friend_tags _ft WHERE _ft.friend_id = f.id AND _ft.tag_id = ?)`,
      params: [itemId],
    };
  }
  return { sql: `f.contact_mark_id = ?`, params: [itemId] };
}

/**
 * Build an OR condition across all itemIds in a group.
 * If itemIds is empty, returns an impossible condition (1=0).
 */
function buildGroupCondition(type: AxisType, itemIds: string[]): { sql: string; params: unknown[] } {
  if (itemIds.length === 0) {
    return { sql: '1=0', params: [] };
  }
  const parts = itemIds.map((id) => buildItemCondition(type, id));
  const sql = parts.map((p) => p.sql).join(' OR ');
  const params = parts.flatMap((p) => p.params);
  return { sql: `(${sql})`, params };
}

async function countUsersWithConditions(
  db: D1Database,
  fromTs: string,
  toTs: string,
  cond1?: { sql: string; params: unknown[] },
  cond2?: { sql: string; params: unknown[] },
): Promise<number> {
  const conditions = ['f.created_at >= ?', 'f.created_at <= ?'];
  const params: unknown[] = [fromTs, toTs];
  if (cond1) { conditions.push(cond1.sql); params.push(...cond1.params); }
  if (cond2) { conditions.push(cond2.sql); params.push(...cond2.params); }
  const row = await db
    .prepare(`SELECT COUNT(DISTINCT f.id) as count FROM friends f WHERE ${conditions.join(' AND ')}`)
    .bind(...params)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

// GET /api/cross-analyses
crossAnalysisRoutes.get('/api/cross-analyses', async (c) => {
  try {
    const lineAccountId = c.req.query('lineAccountId');
    let result;
    if (lineAccountId) {
      result = await c.env.DB
        .prepare('SELECT * FROM cross_analysis_definitions WHERE line_account_id = ? ORDER BY created_at DESC')
        .bind(lineAccountId)
        .all<CrossAnalysisRow>();
    } else {
      result = await c.env.DB
        .prepare('SELECT * FROM cross_analysis_definitions ORDER BY created_at DESC')
        .all<CrossAnalysisRow>();
    }
    return c.json({ success: true, data: result.results.map(serializeDefinition) });
  } catch (err) {
    console.error('GET /api/cross-analyses error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/cross-analyses/users — fetch friend list matching cell conditions (must be BEFORE /:id)
crossAnalysisRoutes.post('/api/cross-analyses/users', async (c) => {
  try {
    const body = await c.req.json<{
      period: { from: string; to: string };
      axis1: { type: AxisType; itemIds: string[] };
      axis2: { type: AxisType; itemIds: string[] };
    }>();

    const fromTs = `${body.period.from}T00:00:00`;
    const toTs = `${body.period.to}T23:59:59`;
    const cond1 = buildGroupCondition(body.axis1.type, body.axis1.itemIds);
    const cond2 = buildGroupCondition(body.axis2.type, body.axis2.itemIds);

    const conditions = ['f.created_at >= ?', 'f.created_at <= ?'];
    const params: unknown[] = [fromTs, toTs];
    if (cond1.sql !== '1=0') { conditions.push(cond1.sql); params.push(...cond1.params); }
    if (cond2.sql !== '1=0') { conditions.push(cond2.sql); params.push(...cond2.params); }

    const result = await c.env.DB
      .prepare(`SELECT DISTINCT f.id, f.display_name, f.picture_url, f.line_user_id, cm.name as contact_mark_name, cm.color as contact_mark_color FROM friends f LEFT JOIN contact_marks cm ON cm.id = f.contact_mark_id WHERE ${conditions.join(' AND ')} ORDER BY f.display_name ASC`)
      .bind(...params)
      .all<{ id: string; display_name: string; picture_url: string | null; line_user_id: string; contact_mark_name: string | null; contact_mark_color: string | null }>();

    return c.json({
      success: true,
      data: result.results.map((r) => ({
        id: r.id,
        displayName: r.display_name,
        pictureUrl: r.picture_url,
        lineUserId: r.line_user_id,
        contactMarkName: r.contact_mark_name,
        contactMarkColor: r.contact_mark_color,
      })),
    });
  } catch (err) {
    console.error('POST /api/cross-analyses/users error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/cross-analyses/run  (must be BEFORE /:id)
crossAnalysisRoutes.post('/api/cross-analyses/run', async (c) => {
  try {
    const body = await c.req.json<RunRequest>();
    const from = body.period?.from ?? new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const to = body.period?.to ?? new Date().toISOString().slice(0, 10);
    const fromTs = `${from}T00:00:00`;
    const toTs = `${to}T23:59:59`;
    const { axis1, axis2 } = body;

    const axis1Groups = configToGroups(axis1);
    const axis2Groups = configToGroups(axis2);

    // Build axis items from groups (id = group.id, name = group.name)
    const axis1Items = axis1Groups.map((g) => ({ id: g.id, name: g.name }));
    const axis2Items = axis2Groups.map((g) => ({ id: g.id, name: g.name }));

    // Cells: each axis1 group × each axis2 group
    const cells: Record<string, Record<string, number>> = {};
    for (const grp1 of axis1Groups) {
      cells[grp1.id] = {};
      const cond1 = buildGroupCondition(axis1.type, grp1.itemIds);
      for (const grp2 of axis2Groups) {
        const cond2 = buildGroupCondition(axis2.type, grp2.itemIds);
        cells[grp1.id][grp2.id] = await countUsersWithConditions(
          c.env.DB, fromTs, toTs, cond1, cond2,
        );
      }
    }

    // Row totals: grp1 AND (any grp2)
    const rowTotals: Record<string, number> = {};
    const allAxis2ItemIds = axis2Groups.flatMap((g) => g.itemIds);
    const a2OrCond = buildGroupCondition(axis2.type, allAxis2ItemIds);
    for (const grp1 of axis1Groups) {
      const cond1 = buildGroupCondition(axis1.type, grp1.itemIds);
      rowTotals[grp1.id] = await countUsersWithConditions(
        c.env.DB, fromTs, toTs, cond1, a2OrCond,
      );
    }

    // Col totals: grp2 AND (any grp1)
    const colTotals: Record<string, number> = {};
    const allAxis1ItemIds = axis1Groups.flatMap((g) => g.itemIds);
    const a1OrCond = buildGroupCondition(axis1.type, allAxis1ItemIds);
    for (const grp2 of axis2Groups) {
      const cond2 = buildGroupCondition(axis2.type, grp2.itemIds);
      colTotals[grp2.id] = await countUsersWithConditions(
        c.env.DB, fromTs, toTs, cond2, a1OrCond,
      );
    }

    return c.json({
      success: true,
      data: {
        name: body.name ?? 'クロス分析',
        period: { from, to },
        axis1Items,
        axis2Items,
        cells,
        rowTotals,
        colTotals,
      },
    });
  } catch (err) {
    console.error('POST /api/cross-analyses/run error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/** List every YYYY-MM-DD from `from` to `to` inclusive. */
function listDates(from: string, to: string): string[] {
  const dates: string[] = [];
  const end = new Date(`${to}T00:00:00Z`).getTime();
  for (let t = new Date(`${from}T00:00:00Z`).getTime(); t <= end; t += 86400000) {
    dates.push(new Date(t).toISOString().slice(0, 10));
  }
  return dates;
}

/** Count matching friends per registration day (JST date prefix of created_at). */
async function countUsersPerDay(
  db: D1Database,
  fromTs: string,
  toTs: string,
  cond1: { sql: string; params: unknown[] },
  cond2: { sql: string; params: unknown[] },
): Promise<Map<string, number>> {
  const result = await db
    .prepare(
      `SELECT substr(f.created_at, 1, 10) as d, COUNT(DISTINCT f.id) as count FROM friends f
       WHERE f.created_at >= ? AND f.created_at <= ? AND ${cond1.sql} AND ${cond2.sql}
       GROUP BY d`,
    )
    .bind(fromTs, toTs, ...cond1.params, ...cond2.params)
    .all<{ d: string; count: number }>();
  return new Map(result.results.map((r) => [r.d, r.count]));
}

// POST /api/cross-analyses/export-sheet — send daily cross-analysis counts to the 収支表
// spreadsheet via an Apps Script web app (must be BEFORE /:id)
crossAnalysisRoutes.post('/api/cross-analyses/export-sheet', async (c) => {
  try {
    const url = c.env.SHEETS_WEBHOOK_URL;
    const secret = c.env.SHEETS_WEBHOOK_SECRET;
    if (!url || !secret) {
      return c.json({ success: false, error: 'スプレッドシート連携が未設定です（SHEETS_WEBHOOK_URL / SHEETS_WEBHOOK_SECRET）' }, 400);
    }

    const body = await c.req.json<RunRequest>();
    const from = body.period?.from;
    const to = body.period?.to;
    if (!from || !to || from > to) {
      return c.json({ success: false, error: '期間が正しくありません' }, 400);
    }
    const dates = listDates(from, to);
    if (dates.length > 400) {
      return c.json({ success: false, error: '期間は400日以内にしてください' }, 400);
    }
    const fromTs = `${from}T00:00:00`;
    const toTs = `${to}T23:59:59`;

    const axis1Groups = configToGroups(body.axis1);
    const axis2Groups = configToGroups(body.axis2);

    // One column per cell, plus a per-row total (same as 行合計 on screen = sum of cells)
    const headers: string[] = [];
    const columns: Map<string, number>[] = [];
    for (const grp1 of axis1Groups) {
      const cond1 = buildGroupCondition(body.axis1.type, grp1.itemIds);
      const rowCols: Map<string, number>[] = [];
      for (const grp2 of axis2Groups) {
        const cond2 = buildGroupCondition(body.axis2.type, grp2.itemIds);
        const perDay = await countUsersPerDay(c.env.DB, fromTs, toTs, cond1, cond2);
        headers.push(`${grp1.name}×${grp2.name}`);
        columns.push(perDay);
        rowCols.push(perDay);
      }
      const total = new Map<string, number>();
      for (const d of dates) total.set(d, rowCols.reduce((s, m) => s + (m.get(d) ?? 0), 0));
      headers.push(`${grp1.name}（合計）`);
      columns.push(total);
    }

    const rows = dates.map((d) => [d, ...columns.map((m) => m.get(d) ?? 0)]);
    const sheetName = `LINE日別_${body.name || 'クロス分析'}`;

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret, sheetName, headers, rows }),
    });
    const text = await res.text();
    let gas: { ok?: boolean; error?: string; written?: number } = {};
    try { gas = JSON.parse(text); } catch { /* non-JSON (e.g. Google login page) */ }
    if (!res.ok || !gas.ok) {
      console.error('export-sheet GAS error:', res.status, text.slice(0, 500));
      return c.json({ success: false, error: `スプレッドシートへの書き込みに失敗しました: ${gas.error ?? `HTTP ${res.status}`}` }, 502);
    }

    return c.json({ success: true, data: { sheetName, days: dates.length, columns: headers.length } });
  } catch (err) {
    console.error('POST /api/cross-analyses/export-sheet error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/cross-analyses/line-daily-export — run the 収支表 daily export now
// (same job as the daily cron). Body { from?, to? } defaults to the last 30 days. (must be BEFORE /:id)
crossAnalysisRoutes.post('/api/cross-analyses/line-daily-export', async (c) => {
  try {
    const body = await c.req.json<{ from?: string; to?: string }>().catch(() => ({} as { from?: string; to?: string }));
    const to = body.to ?? todayJst();
    const from = body.from ?? addDays(to, -29);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
      return c.json({ success: false, error: '期間が正しくありません' }, 400);
    }
    if (addDays(from, 400) <= to) {
      return c.json({ success: false, error: '期間は400日以内にしてください' }, 400);
    }
    const results = await exportLineDaily(c.env, from, to);
    const ok = results.every((r) => r.ok);
    return c.json({ success: ok, data: { from, to, results } }, ok ? 200 : 502);
  } catch (err) {
    console.error('POST /api/cross-analyses/line-daily-export error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/cross-analyses
crossAnalysisRoutes.post('/api/cross-analyses', async (c) => {
  try {
    const body = await c.req.json<{ name: string; axis1: AxisConfig; axis2: AxisConfig; lineAccountId?: string | null; period?: { from?: string; to?: string } }>();
    if (!body.name) return c.json({ success: false, error: 'name is required' }, 400);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await c.env.DB
      .prepare('INSERT INTO cross_analysis_definitions (id, name, axis1_label, axis2_label, axis1_groups, axis2_groups, period_from, period_to, line_account_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(
        id, body.name,
        TYPE_LABEL[body.axis1.type], TYPE_LABEL[body.axis2.type],
        JSON.stringify(body.axis1), JSON.stringify(body.axis2),
        body.period?.from ?? null, body.period?.to ?? null,
        body.lineAccountId ?? null,
        now, now,
      )
      .run();
    const row = await c.env.DB.prepare('SELECT * FROM cross_analysis_definitions WHERE id = ?').bind(id).first<CrossAnalysisRow>();
    return c.json({ success: true, data: serializeDefinition(row!) }, 201);
  } catch (err) {
    console.error('POST /api/cross-analyses error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/cross-analyses/:id
crossAnalysisRoutes.get('/api/cross-analyses/:id', async (c) => {
  try {
    const row = await c.env.DB.prepare('SELECT * FROM cross_analysis_definitions WHERE id = ?').bind(c.req.param('id')).first<CrossAnalysisRow>();
    if (!row) return c.json({ success: false, error: 'Not found' }, 404);
    return c.json({ success: true, data: serializeDefinition(row) });
  } catch (err) {
    console.error('GET /api/cross-analyses/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// PATCH /api/cross-analyses/:id
crossAnalysisRoutes.patch('/api/cross-analyses/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const body = await c.req.json<Partial<{ name: string; axis1: AxisConfig; axis2: AxisConfig; period: { from?: string; to?: string } }>>();
    const existing = await c.env.DB.prepare('SELECT * FROM cross_analysis_definitions WHERE id = ?').bind(id).first<CrossAnalysisRow>();
    if (!existing) return c.json({ success: false, error: 'Not found' }, 404);
    let existingAxis1: AxisConfig = { type: 'tag', itemIds: [] };
    let existingAxis2: AxisConfig = { type: 'contact_mark', itemIds: [] };
    try { existingAxis1 = JSON.parse(existing.axis1_groups) as AxisConfig; } catch { /* legacy */ }
    try { existingAxis2 = JSON.parse(existing.axis2_groups) as AxisConfig; } catch { /* legacy */ }
    const now = new Date().toISOString();
    const newAxis1 = body.axis1 ?? existingAxis1;
    const newAxis2 = body.axis2 ?? existingAxis2;
    await c.env.DB
      .prepare('UPDATE cross_analysis_definitions SET name=?, axis1_label=?, axis2_label=?, axis1_groups=?, axis2_groups=?, period_from=?, period_to=?, updated_at=? WHERE id=?')
      .bind(
        body.name ?? existing.name,
        TYPE_LABEL[newAxis1.type], TYPE_LABEL[newAxis2.type],
        JSON.stringify(newAxis1), JSON.stringify(newAxis2),
        body.period?.from ?? existing.period_from ?? null,
        body.period?.to ?? existing.period_to ?? null,
        now, id,
      )
      .run();
    const updated = await c.env.DB.prepare('SELECT * FROM cross_analysis_definitions WHERE id = ?').bind(id).first<CrossAnalysisRow>();
    return c.json({ success: true, data: serializeDefinition(updated!) });
  } catch (err) {
    console.error('PATCH /api/cross-analyses/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// DELETE /api/cross-analyses/:id
crossAnalysisRoutes.delete('/api/cross-analyses/:id', async (c) => {
  try {
    await c.env.DB.prepare('DELETE FROM cross_analysis_definitions WHERE id = ?').bind(c.req.param('id')).run();
    return c.json({ success: true, data: null });
  } catch (err) {
    console.error('DELETE /api/cross-analyses/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

export { crossAnalysisRoutes };
