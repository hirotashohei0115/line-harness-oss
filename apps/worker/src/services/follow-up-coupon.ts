/**
 * 後追いクーポン: 前日に見積もりして、まだ依頼していない人へ毎日 JST 10:00 に送る（MacBook）
 */

import { getUnsentFollowUpQuotes, jstNow, markFollowSent, upsertChatOnOutgoingMessage } from '@line-crm/db';
import { LineClient } from '@line-crm/line-sdk';

/** 2026-12-23 から送信停止中。再開するときは true にする（管理画面の表示も連動） */
export const FOLLOW_UP_COUPON_ENABLED: boolean = false;

export function buildFollowUpFlex() {
  return {
    type: 'flex' as const,
    altText: '【限定】修理料金 1,500円OFFのご案内',
    contents: {
      type: 'bubble',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#FF6B35',
        contents: [
          { type: 'text', text: '期間限定オファー', color: '#FFFFFF', size: 'sm', weight: 'bold' },
          { type: 'text', text: '1,500円OFF', color: '#FFFFFF', size: 'xxl', weight: 'bold' },
        ],
      },
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'md',
        contents: [
          {
            type: 'text',
            text: '昨日はお見積りいただきありがとうございました！',
            wrap: true,
            size: 'sm',
            color: '#555555',
          },
          {
            type: 'text',
            text: '今だけの特別クーポンをご用意しました🎉\n修理料金から1,500円OFFでご対応いたします。',
            wrap: true,
            size: 'sm',
            color: '#333333',
          },
          {
            type: 'text',
            text: '※本日中にご依頼の方が対象となります',
            wrap: true,
            size: 'xs',
            color: '#AAAAAA',
          },
        ],
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        contents: [
          {
            type: 'button',
            style: 'primary',
            color: '#FF6B35',
            action: {
              type: 'postback',
              label: '今すぐ修理を依頼する',
              data: 'action=start_repair',
              displayText: '修理を依頼する',
            },
          },
        ],
      },
    },
  };
}

export async function processRepairFollowUps(db: D1Database, defaultToken: string): Promise<void> {
  if (!FOLLOW_UP_COUPON_ENABLED) return;

  const nowUtc = Date.now();
  const jstNowMs = nowUtc + 9 * 60 * 60 * 1000;
  const jstToday = new Date(jstNowMs).toISOString().slice(0, 10);
  const jstYesterdayMs = jstNowMs - 24 * 60 * 60 * 1000;
  const jstYesterday = new Date(jstYesterdayMs).toISOString().slice(0, 10);

  const quotes = await getUnsentFollowUpQuotes(db, `${jstYesterday}T00:00:00`, `${jstToday}T00:00:00`);
  const lineClient = new LineClient(defaultToken);
  const flexMsg = buildFollowUpFlex();

  const sentFriendIds = new Set<string>();
  for (const quote of quotes) {
    if (sentFriendIds.has(quote.friend_id)) continue;
    sentFriendIds.add(quote.friend_id);
    try {
      await lineClient.pushMessage(quote.line_user_id, [flexMsg]);
      await markFollowSent(db, quote.id);
    } catch (err) {
      console.error(`Follow-up send error for quote ${quote.id}:`, err);
      continue;
    }
    // 個別チャットに表示されるように記録する（失敗しても送信済みの扱いは変えない）
    try {
      await db
        .prepare(
          `INSERT INTO messages_log (id, friend_id, direction, message_type, content, delivery_type, created_at)
           VALUES (?, ?, 'outgoing', 'flex', ?, 'push', ?)`,
        )
        .bind(crypto.randomUUID(), quote.friend_id, JSON.stringify(flexMsg.contents), jstNow())
        .run();
      await upsertChatOnOutgoingMessage(db, quote.friend_id);
    } catch (err) {
      console.error(`Follow-up chat log error for quote ${quote.id}:`, err);
    }
  }
}
