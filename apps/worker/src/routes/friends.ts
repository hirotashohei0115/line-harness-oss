import { Hono } from 'hono';
import {
  getFriends,
  getFriendById,
  getFriendCount,
  addTagToFriend,
  removeTagFromFriend,
  getFriendTags,
  getScenarios,
  enrollFriendInScenario,
  getActiveNotificationRulesByEvent,
  createNotification,
  updateNotificationStatus,
  jstNow,
} from '@line-crm/db';
import { sendChatworkMessage } from '../lib/chatwork.js';
import type { Friend as DbFriend, Tag as DbTag } from '@line-crm/db';
import { fireEvent } from '../services/event-bus.js';
import { buildMessage } from '../services/step-delivery.js';
import type { Env } from '../index.js';

const friends = new Hono<Env>();

/** Convert a D1 snake_case Friend row to the shared camelCase shape */
function serializeFriend(row: DbFriend) {
  return {
    id: row.id,
    lineUserId: row.line_user_id,
    displayName: row.display_name,
    pictureUrl: row.picture_url,
    statusMessage: row.status_message,
    isFollowing: Boolean(row.is_following),
    metadata: JSON.parse(row.metadata || '{}'),
    refCode: (row as unknown as Record<string, unknown>).ref_code as string | null,
    contactMarkId: (row as unknown as Record<string, unknown>).contact_mark_id as string | null,
    isPinned: Boolean((row as unknown as Record<string, unknown>).is_pinned),
    pinnedAt: (row as unknown as Record<string, unknown>).pinned_at as string | null,
    userId: row.user_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Convert a D1 snake_case Tag row to the shared camelCase shape */
function serializeTag(row: DbTag) {
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    createdAt: row.created_at,
  };
}

// GET /api/friends - list with pagination
friends.get('/api/friends', async (c) => {
  try {
    const limit = Number(c.req.query('limit') ?? '50');
    const offset = Number(c.req.query('offset') ?? '0');
    const tagId = c.req.query('tagId');
    const lineAccountId = c.req.query('lineAccountId');
    const markId = c.req.query('markId');
    const tagIdsParam = c.req.query('tagIds')
    const tagIds = tagIdsParam ? tagIdsParam.split(',').filter(Boolean) : []
    const dateFrom = c.req.query('dateFrom');
    const dateTo = c.req.query('dateTo');
    const nameQuery = (c.req.query('q') ?? '').trim();

    const db = c.env.DB;

    // Build WHERE conditions
    const conditions: string[] = [];
    const binds: unknown[] = [];
    if (tagId) {
      conditions.push('EXISTS (SELECT 1 FROM friend_tags ft WHERE ft.friend_id = f.id AND ft.tag_id = ?)');
      binds.push(tagId);
    }
    if (lineAccountId) {
      conditions.push('f.line_account_id = ?');
      binds.push(lineAccountId);
    }
    if (markId) {
      conditions.push('f.contact_mark_id = ?');
      binds.push(markId);
    }
    if (tagIds.length > 0) {
      const ph = tagIds.map(() => '?').join(',')
      conditions.push(`EXISTS (SELECT 1 FROM friend_tags ft WHERE ft.friend_id = f.id AND ft.tag_id IN (${ph}))`)
      binds.push(...tagIds)
    }
    if (dateFrom) {
      conditions.push('f.created_at >= ?');
      binds.push(`${dateFrom}T00:00:00`);
    }
    if (dateTo) {
      conditions.push('f.created_at <= ?');
      binds.push(`${dateTo}T23:59:59`);
    }
    if (nameQuery) {
      // 表示名の部分一致（% と _ は文字としてそのまま検索する）
      conditions.push("f.display_name LIKE ? ESCAPE '\\'");
      binds.push(`%${nameQuery.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countStmt = db.prepare(`SELECT COUNT(*) as count FROM friends f ${where}`);
    const totalRow = await (binds.length > 0 ? countStmt.bind(...binds) : countStmt).first<{ count: number }>();
    const total = totalRow?.count ?? 0;

    const listStmt = db.prepare(
      `SELECT f.* FROM friends f ${where} ORDER BY f.created_at DESC LIMIT ? OFFSET ?`,
    );
    const listBinds = [...binds, limit, offset];
    const listResult = await listStmt.bind(...listBinds).all<DbFriend>();
    const items = listResult.results;

    // Fetch tags for each friend in parallel so the list response includes tags
    const itemsWithTags = await Promise.all(
      items.map(async (friend) => {
        const tags = await getFriendTags(db, friend.id);
        return { ...serializeFriend(friend), tags: tags.map(serializeTag) };
      }),
    );

    return c.json({
      success: true,
      data: {
        items: itemsWithTags,
        total,
        page: Math.floor(offset / limit) + 1,
        limit,
        hasNextPage: offset + limit < total,
      },
    });
  } catch (err) {
    console.error('GET /api/friends error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/friends/export - CSV export of all friends matching the current filters (no pagination)
friends.get('/api/friends/export', async (c) => {
  try {
    const tagId = c.req.query('tagId');
    const lineAccountId = c.req.query('lineAccountId');
    const markId = c.req.query('markId');
    const tagIdsParam = c.req.query('tagIds');
    const tagIds = tagIdsParam ? tagIdsParam.split(',').filter(Boolean) : [];
    const dateFrom = c.req.query('dateFrom');
    const dateTo = c.req.query('dateTo');
    const nameQuery = (c.req.query('q') ?? '').trim();

    const db = c.env.DB;

    const conditions: string[] = [];
    const binds: unknown[] = [];
    if (tagId) {
      conditions.push('EXISTS (SELECT 1 FROM friend_tags ft WHERE ft.friend_id = f.id AND ft.tag_id = ?)');
      binds.push(tagId);
    }
    if (lineAccountId) {
      conditions.push('f.line_account_id = ?');
      binds.push(lineAccountId);
    }
    if (markId) {
      conditions.push('f.contact_mark_id = ?');
      binds.push(markId);
    }
    if (tagIds.length > 0) {
      const ph = tagIds.map(() => '?').join(',');
      conditions.push(`EXISTS (SELECT 1 FROM friend_tags ft WHERE ft.friend_id = f.id AND ft.tag_id IN (${ph}))`);
      binds.push(...tagIds);
    }
    if (dateFrom) {
      conditions.push('f.created_at >= ?');
      binds.push(`${dateFrom}T00:00:00`);
    }
    if (dateTo) {
      conditions.push('f.created_at <= ?');
      binds.push(`${dateTo}T23:59:59`);
    }
    if (nameQuery) {
      // 表示名の部分一致（% と _ は文字としてそのまま検索する）
      conditions.push("f.display_name LIKE ? ESCAPE '\\'");
      binds.push(`%${nameQuery.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const listStmt = db.prepare(`
      SELECT f.*, cm.name as mark_name,
        (SELECT GROUP_CONCAT(t.name, ';') FROM friend_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.friend_id = f.id) as tag_names,
        (SELECT mo.phone FROM mail_orders mo WHERE mo.friend_id = f.id ORDER BY mo.created_at DESC LIMIT 1) as mo_phone,
        (SELECT mo.postal_code FROM mail_orders mo WHERE mo.friend_id = f.id ORDER BY mo.created_at DESC LIMIT 1) as mo_postal_code,
        (SELECT mo.address FROM mail_orders mo WHERE mo.friend_id = f.id ORDER BY mo.created_at DESC LIMIT 1) as mo_address,
        (SELECT value FROM friend_attributes WHERE friend_id = f.id AND key = 'phone' LIMIT 1) as attr_phone,
        (SELECT rp.name FROM repair_quotes rq LEFT JOIN repair_products rp ON rp.id = rq.product_id WHERE rq.friend_id = f.id ORDER BY rq.created_at DESC LIMIT 1) as rq_product_name,
        (SELECT rq.model_name FROM repair_quotes rq WHERE rq.friend_id = f.id ORDER BY rq.created_at DESC LIMIT 1) as rq_model_name,
        (SELECT rs.name FROM repair_quotes rq LEFT JOIN repair_symptoms rs ON rs.id = rq.symptom_id WHERE rq.friend_id = f.id ORDER BY rq.created_at DESC LIMIT 1) as rq_symptom_name,
        (SELECT rq.price_from FROM repair_quotes rq WHERE rq.friend_id = f.id ORDER BY rq.created_at DESC LIMIT 1) as rq_price_from,
        (SELECT rq.price_to FROM repair_quotes rq WHERE rq.friend_id = f.id ORDER BY rq.created_at DESC LIMIT 1) as rq_price_to,
        (SELECT rq.status FROM repair_quotes rq WHERE rq.friend_id = f.id ORDER BY rq.created_at DESC LIMIT 1) as rq_status
      FROM friends f
      LEFT JOIN contact_marks cm ON cm.id = f.contact_mark_id
      ${where}
      ORDER BY f.created_at DESC
    `);
    type ExportRow = DbFriend & {
      mark_name: string | null; tag_names: string | null;
      mo_phone: string | null; mo_postal_code: string | null; mo_address: string | null; attr_phone: string | null;
      rq_product_name: string | null; rq_model_name: string | null; rq_symptom_name: string | null;
      rq_price_from: number | null; rq_price_to: number | null; rq_status: string | null;
    };
    const listResult = await (binds.length > 0 ? listStmt.bind(...binds) : listStmt).all<ExportRow>();

    const escapeCsv = (value: string) => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);

    const statusLabel = (status: string | null) =>
      status === 'quoted' ? '見積済' : status === 'ordered' ? '受注済' : status === 'cancelled' ? 'キャンセル' : '';

    const priceRange = (from: number | null, to: number | null) =>
      from == null ? '' : to ? `¥${from.toLocaleString()}〜¥${to.toLocaleString()}` : `¥${from.toLocaleString()}〜`;

    const header = [
      '表示名', 'LINEユーザーID', 'タグ', 'マーク', '友だち状態', '登録日',
      '電話番号', '郵便番号', 'ご住所', '機種', '症状', '見積金額', '修理ステータス',
    ];
    const rows = listResult.results.map((friend) => [
      friend.display_name ?? '',
      friend.line_user_id,
      (friend.tag_names ?? '').split(';').filter(Boolean).join(' / '),
      friend.mark_name ?? '',
      friend.is_following ? '友だち' : 'ブロック済み',
      friend.created_at,
      friend.mo_phone ?? friend.attr_phone ?? '',
      friend.mo_postal_code ?? '',
      friend.mo_address ?? '',
      [friend.rq_product_name, friend.rq_model_name].filter(Boolean).join(' '),
      friend.rq_symptom_name ?? '',
      priceRange(friend.rq_price_from, friend.rq_price_to),
      statusLabel(friend.rq_status),
    ].map((v) => escapeCsv(String(v))).join(','));

    const csv = [header.join(','), ...rows].join('\r\n');
    const filename = `friends_${jstNow().slice(0, 10)}.csv`;

    return new Response('﻿' + csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
      },
    });
  } catch (err) {
    console.error('GET /api/friends/export error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/friends/count - friend count (must be before /:id)
friends.get('/api/friends/count', async (c) => {
  try {
    const lineAccountId = c.req.query('lineAccountId');
    let count: number;
    if (lineAccountId) {
      const row = await c.env.DB.prepare('SELECT COUNT(*) as count FROM friends WHERE is_following = 1 AND line_account_id = ?')
        .bind(lineAccountId).first<{ count: number }>();
      count = row?.count ?? 0;
    } else {
      count = await getFriendCount(c.env.DB);
    }
    return c.json({ success: true, data: { count } });
  } catch (err) {
    console.error('GET /api/friends/count error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/friends/ref-stats - ref code attribution stats
friends.get('/api/friends/ref-stats', async (c) => {
  try {
    const lineAccountId = c.req.query('lineAccountId');
    const where = lineAccountId ? 'WHERE line_account_id = ?' : 'WHERE ref_code IS NOT NULL';
    const binds = lineAccountId ? [lineAccountId] : [];
    const stmt = c.env.DB.prepare(
      `SELECT ref_code, COUNT(*) as count FROM friends ${where} AND ref_code IS NOT NULL GROUP BY ref_code ORDER BY count DESC`,
    );
    const result = await (binds.length > 0 ? stmt.bind(...binds) : stmt).all<{ ref_code: string; count: number }>();
    const total = await c.env.DB.prepare(
      `SELECT COUNT(*) as count FROM friends ${lineAccountId ? 'WHERE line_account_id = ?' : ''} ${lineAccountId ? 'AND' : 'WHERE'} ref_code IS NOT NULL`,
    ).bind(...(lineAccountId ? [lineAccountId] : [])).first<{ count: number }>();
    return c.json({
      success: true,
      data: {
        routes: result.results.map((r) => ({ refCode: r.ref_code, friendCount: r.count })),
        totalWithRef: total?.count ?? 0,
      },
    });
  } catch (err) {
    console.error('GET /api/friends/ref-stats error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/friends/search?q=keyword — cross-table search
friends.get('/api/friends/search', async (c) => {
  try {
    const q = c.req.query('q') ?? ''
    if (!q.trim()) return c.json({ success: true, data: [] })
    const like = `%${q.trim()}%`
    const result = await c.env.DB
      .prepare(`
        SELECT DISTINCT f.id FROM friends f
        LEFT JOIN mail_orders mo ON mo.friend_id = f.id
        WHERE f.display_name LIKE ?
           OR mo.phone LIKE ?
           OR mo.postal_code LIKE ?
           OR mo.address LIKE ?
      `)
      .bind(like, like, like, like)
      .all<{ id: string }>()
    return c.json({ success: true, data: result.results.map((r) => r.id) })
  } catch (err) {
    console.error('GET /api/friends/search error:', err)
    return c.json({ success: false, error: 'Internal server error' }, 500)
  }
})

// GET /api/friends/:id - get single friend with tags
friends.get('/api/friends/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const db = c.env.DB;

    const [friend, tags] = await Promise.all([
      getFriendById(db, id),
      getFriendTags(db, id),
    ]);

    if (!friend) {
      return c.json({ success: false, error: 'Friend not found' }, 404);
    }

    return c.json({
      success: true,
      data: {
        ...serializeFriend(friend),
        tags: tags.map(serializeTag),
      },
    });
  } catch (err) {
    console.error('GET /api/friends/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// PATCH /api/friends/:id — update display_name
friends.patch('/api/friends/:id', async (c) => {
  try {
    const friendId = c.req.param('id')
    const body = await c.req.json<{ display_name?: string }>()
    if (body.display_name === undefined) {
      return c.json({ success: false, error: 'display_name is required' }, 400)
    }
    const now = jstNow()
    await c.env.DB
      .prepare('UPDATE friends SET display_name = ?, updated_at = ? WHERE id = ?')
      .bind(body.display_name.trim(), now, friendId)
      .run()
    return c.json({ success: true, data: null })
  } catch (err) {
    console.error('PATCH /api/friends/:id error:', err)
    return c.json({ success: false, error: 'Internal server error' }, 500)
  }
})

// PATCH /api/friends/:id/pin — pin/unpin a friend (per-staff via staff_pins table)
friends.patch('/api/friends/:id/pin', async (c) => {
  try {
    const friendId = c.req.param('id')
    const body = await c.req.json<{ pinned: boolean }>()
    const staffId = c.get('staff')?.id ?? 'env-owner'
    const now = jstNow()
    if (body.pinned) {
      await c.env.DB
        .prepare('INSERT OR REPLACE INTO staff_pins (id, staff_id, friend_id, pinned_at) VALUES (?, ?, ?, ?)')
        .bind(crypto.randomUUID(), staffId, friendId, now)
        .run()
    } else {
      await c.env.DB
        .prepare('DELETE FROM staff_pins WHERE staff_id = ? AND friend_id = ?')
        .bind(staffId, friendId)
        .run()
    }
    return c.json({ success: true, data: null })
  } catch (err) {
    console.error('PATCH /api/friends/:id/pin error:', err)
    return c.json({ success: false, error: 'Internal server error' }, 500)
  }
})

// POST /api/friends/:id/tags - add tag
friends.post('/api/friends/:id/tags', async (c) => {
  try {
    const friendId = c.req.param('id');
    const body = await c.req.json<{ tagId: string }>();

    if (!body.tagId) {
      return c.json({ success: false, error: 'tagId is required' }, 400);
    }

    const db = c.env.DB;
    await addTagToFriend(db, friendId, body.tagId);

    // Enroll in tag_added scenarios that match this tag
    const allScenarios = await getScenarios(db);
    for (const scenario of allScenarios) {
      if (scenario.trigger_type === 'tag_added' && scenario.is_active && scenario.trigger_tag_id === body.tagId) {
        const existing = await db
          .prepare(`SELECT id FROM friend_scenarios WHERE friend_id = ? AND scenario_id = ?`)
          .bind(friendId, scenario.id)
          .first();
        if (!existing) {
          await enrollFriendInScenario(db, friendId, scenario.id);
        }
      }
    }

    // イベントバス発火
    await fireEvent(db, 'tag_added', { friendId, eventData: { tagId: body.tagId, action: 'add' } });
    await fireEvent(db, 'tag_change', { friendId, eventData: { tagId: body.tagId, action: 'add' } });

    // tag_added 通知ルールでChatwork/LINE通知
    try {
      const tagRow = await db.prepare('SELECT name FROM tags WHERE id = ?').bind(body.tagId).first<{ name: string }>();
      const tagName = tagRow?.name ?? '';

      const notifRules = await getActiveNotificationRulesByEvent(db, 'tag_added');
      for (const rule of notifRules) {
        const channels: string[] = JSON.parse(rule.channels);
        const conditions = JSON.parse(rule.conditions) as Record<string, unknown>;

        if (conditions.tagName && conditions.tagName !== tagName) continue;

        if (channels.includes('chatwork')) {
          const apiToken = (conditions.chatworkApiToken as string | undefined) || c.env.CHATWORK_API_TOKEN;
          const roomId = (conditions.chatworkRoomId as string | undefined) || c.env.CHATWORK_ROOM_ID;
          if (!apiToken || !roomId) continue;
          const toPrefix = conditions.chatworkToId
            ? (conditions.chatworkToId as string).split(',').map((id) => `[To:${id.trim()}]`).join('') + '\n'
            : '';
          const friendRow = await db.prepare('SELECT display_name FROM friends WHERE id = ? LIMIT 1').bind(friendId).first<{ display_name: string }>();
          const msgBody = `${toPrefix}[info][title]${rule.name}[/title]タグ付与：${tagName}\nユーザー：${friendRow?.display_name ?? friendId}[/info]`;
          const notifRecord = await createNotification(db, {
            ruleId: rule.id, eventType: 'tag_added', title: rule.name, body: msgBody, channel: 'chatwork',
          });
          try {
            await sendChatworkMessage(apiToken, roomId, msgBody);
            await updateNotificationStatus(db, notifRecord.id, 'sent');
          } catch {
            await updateNotificationStatus(db, notifRecord.id, 'failed');
          }
        }
      }
    } catch (err) {
      console.error('tag_added notification error:', err);
    }

    return c.json({ success: true, data: null }, 201);
  } catch (err) {
    console.error('POST /api/friends/:id/tags error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// DELETE /api/friends/:id/tags/:tagId - remove tag
friends.delete('/api/friends/:id/tags/:tagId', async (c) => {
  try {
    const friendId = c.req.param('id');
    const tagId = c.req.param('tagId');

    await removeTagFromFriend(c.env.DB, friendId, tagId);

    // イベントバス発火: tag_change
    await fireEvent(c.env.DB, 'tag_change', { friendId, eventData: { tagId, action: 'remove' } });

    return c.json({ success: true, data: null });
  } catch (err) {
    console.error('DELETE /api/friends/:id/tags/:tagId error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// PUT /api/friends/:id/metadata - merge metadata fields
friends.put('/api/friends/:id/metadata', async (c) => {
  try {
    const friendId = c.req.param('id');
    const db = c.env.DB;

    const friend = await getFriendById(db, friendId);
    if (!friend) {
      return c.json({ success: false, error: 'Friend not found' }, 404);
    }

    const body = await c.req.json<Record<string, unknown>>();
    const existing = JSON.parse(friend.metadata || '{}');
    const merged = { ...existing, ...body };
    const now = jstNow();

    await db
      .prepare('UPDATE friends SET metadata = ?, updated_at = ? WHERE id = ?')
      .bind(JSON.stringify(merged), now, friendId)
      .run();

    const updated = await getFriendById(db, friendId);
    const tags = await getFriendTags(db, friendId);

    return c.json({
      success: true,
      data: {
        ...serializeFriend(updated!),
        tags: tags.map(serializeTag),
      },
    });
  } catch (err) {
    console.error('PUT /api/friends/:id/metadata error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/friends/:id/messages - get message history
friends.get('/api/friends/:id/messages', async (c) => {
  try {
    const friendId = c.req.param('id');
    const result = await c.env.DB
      .prepare(
        `SELECT id, direction, message_type as messageType, content, created_at as createdAt
         FROM messages_log WHERE friend_id = ? ORDER BY created_at DESC LIMIT 200`,
      )
      .bind(friendId)
      .all<{ id: string; direction: string; messageType: string; content: string; createdAt: string }>();
    return c.json({ success: true, data: result.results.slice().reverse() });
  } catch (err) {
    console.error('GET /api/friends/:id/messages error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/friends/:id/messages - send message to friend
friends.post('/api/friends/:id/messages', async (c) => {
  try {
    const friendId = c.req.param('id');
    const body = await c.req.json<{
      messageType?: string;
      content: string;
      altText?: string;
    }>();

    if (!body.content) {
      return c.json({ success: false, error: 'content is required' }, 400);
    }

    const db = c.env.DB;
    const friend = await getFriendById(db, friendId);
    if (!friend) {
      return c.json({ success: false, error: 'Friend not found' }, 404);
    }

    const { LineClient } = await import('@line-crm/line-sdk');
    // Resolve access token from friend's account (multi-account support)
    let accessToken = c.env.LINE_CHANNEL_ACCESS_TOKEN;
    if ((friend as unknown as Record<string, unknown>).line_account_id) {
      const { getLineAccountById } = await import('@line-crm/db');
      const account = await getLineAccountById(db, (friend as unknown as Record<string, unknown>).line_account_id as string);
      if (account) accessToken = account.channel_access_token;
    }
    const lineClient = new LineClient(accessToken);
    const messageType = body.messageType ?? 'text';

    // Auto-wrap URLs with tracking links (text with URLs → Flex with button)
    const { autoTrackContent } = await import('../services/auto-track.js');
    const tracked = await autoTrackContent(
      db, messageType, body.content,
      c.env.WORKER_URL || new URL(c.req.url).origin,
    );

    const message = buildMessage(tracked.messageType, tracked.content, body.altText);
    await lineClient.pushMessage(friend.line_user_id, [message]);

    // Log outgoing message
    const logId = crypto.randomUUID();
    await db
      .prepare(
        `INSERT INTO messages_log (id, friend_id, direction, message_type, content, broadcast_id, scenario_step_id, created_at)
         VALUES (?, ?, 'outgoing', ?, ?, NULL, NULL, ?)`,
      )
      .bind(logId, friend.id, messageType, body.content, jstNow())
      .run();

    return c.json({ success: true, data: { messageId: logId } });
  } catch (err) {
    console.error('POST /api/friends/:id/messages error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

export { friends };
