import { extractFlexAltText } from '../utils/flex-alt-text.js';

/**
 * イベントバス — システム内イベントの発火と処理
 *
 * イベント発生時に以下を実行:
 * 1. アクティブな送信Webhookへ通知
 * 2. スコアリングルール適用
 * 3. 自動化ルール(IF-THEN)実行
 * 4. 通知ルール処理
 */

import {
  getActiveOutgoingWebhooksByEvent,
  applyScoring,
  getActiveAutomationsByEvent,
  createAutomationLog,
  getActiveNotificationRulesByEvent,
  createNotification,
  updateNotificationStatus,
  addTagToFriend,
  removeTagFromFriend,
  enrollFriendInScenario,
  jstNow,
} from '@line-crm/db';
import { LineClient } from '@line-crm/line-sdk';
import { sendChatworkMessage } from '../lib/chatwork.js';
import { sendAdConversions } from './ad-conversion.js';

export interface EventPayload {
  friendId?: string;
  eventData?: Record<string, unknown>;
  conversionEventName?: string;
  conversionValue?: number;
}

/**
 * イベントを発火し、登録された全ハンドラーを実行
 */
export async function fireEvent(
  db: D1Database,
  eventType: string,
  payload: EventPayload,
  lineAccessToken?: string,
  lineAccountId?: string | null,
  chatworkApiToken?: string,
  chatworkDefaultRoomId?: string,
): Promise<void> {
  const jobs: Promise<unknown>[] = [
    fireOutgoingWebhooks(db, eventType, payload),
    processScoring(db, eventType, payload),
    processAutomations(db, eventType, payload, lineAccessToken, lineAccountId),
    processNotifications(db, eventType, payload, lineAccountId, lineAccessToken, chatworkApiToken, chatworkDefaultRoomId),
  ];

  // Ad conversion postback
  if (payload.friendId && payload.conversionEventName) {
    jobs.push(
      sendAdConversions(db, payload.friendId, payload.conversionEventName, payload.conversionValue),
    );
  }

  await Promise.allSettled(jobs);
}

/** 送信Webhookへの通知 */
async function fireOutgoingWebhooks(
  db: D1Database,
  eventType: string,
  payload: EventPayload,
): Promise<void> {
  try {
    const webhooks = await getActiveOutgoingWebhooksByEvent(db, eventType);
    for (const wh of webhooks) {
      try {
        const body = JSON.stringify({
          event: eventType,
          timestamp: jstNow(),
          data: payload,
        });

        const headers: Record<string, string> = { 'Content-Type': 'application/json' };

        // HMAC署名（シークレットがある場合）
        if (wh.secret) {
          const encoder = new TextEncoder();
          const key = await crypto.subtle.importKey(
            'raw',
            encoder.encode(wh.secret),
            { name: 'HMAC', hash: 'SHA-256' },
            false,
            ['sign'],
          );
          const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(body));
          const hexSignature = Array.from(new Uint8Array(signature))
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('');
          headers['X-Webhook-Signature'] = hexSignature;
        }

        await fetch(wh.url, { method: 'POST', headers, body });
      } catch (err) {
        console.error(`送信Webhook ${wh.id} への通知失敗:`, err);
      }
    }
  } catch (err) {
    console.error('fireOutgoingWebhooks error:', err);
  }
}

/** スコアリングルール適用 */
async function processScoring(
  db: D1Database,
  eventType: string,
  payload: EventPayload,
): Promise<void> {
  if (!payload.friendId) return;
  try {
    await applyScoring(db, payload.friendId, eventType);
  } catch (err) {
    console.error('processScoring error:', err);
  }
}

/** 自動化ルール(IF-THEN)実行 */
async function processAutomations(
  db: D1Database,
  eventType: string,
  payload: EventPayload,
  lineAccessToken?: string,
  lineAccountId?: string | null,
): Promise<void> {
  try {
    const allAutomations = await getActiveAutomationsByEvent(db, eventType);
    // Filter by account: match this account's automations + unassigned (backward compat)
    const automations = allAutomations.filter(
      (a) => !a.line_account_id || !lineAccountId || a.line_account_id === lineAccountId,
    );

    for (const automation of automations) {
      const conditions = JSON.parse(automation.conditions) as Record<string, unknown>;
      const actions = JSON.parse(automation.actions) as Array<{ type: string; params: Record<string, string> }>;

      // 条件チェック（簡易版: 条件が空なら常にマッチ）
      if (!matchConditions(conditions, payload)) continue;

      const results: Array<{ action: string; success: boolean; error?: string }> = [];

      for (const action of actions) {
        try {
          await executeAction(db, action, payload, lineAccessToken);
          results.push({ action: action.type, success: true });
        } catch (err) {
          const errorMsg = err instanceof Error ? err.message : String(err);
          results.push({ action: action.type, success: false, error: errorMsg });
        }
      }

      const allSuccess = results.every((r) => r.success);
      const anySuccess = results.some((r) => r.success);

      await createAutomationLog(db, {
        automationId: automation.id,
        friendId: payload.friendId,
        eventData: JSON.stringify(payload.eventData ?? {}),
        actionsResult: JSON.stringify(results),
        status: allSuccess ? 'success' : anySuccess ? 'partial' : 'failed',
      });
    }
  } catch (err) {
    console.error('processAutomations error:', err);
  }
}

/** 条件マッチング */
function matchConditions(
  conditions: Record<string, unknown>,
  payload: EventPayload,
): boolean {
  // 条件が空 → 常にマッチ
  if (Object.keys(conditions).length === 0) return true;

  // score_threshold チェック
  if (conditions.score_threshold !== undefined && payload.eventData) {
    const currentScore = payload.eventData.currentScore as number | undefined;
    if (currentScore !== undefined && currentScore < (conditions.score_threshold as number)) {
      return false;
    }
  }

  // tag_id チェック
  if (conditions.tag_id !== undefined && payload.eventData) {
    if (payload.eventData.tagId !== conditions.tag_id) return false;
  }

  // keyword チェック（message_received イベント用）
  if (conditions.keyword !== undefined && payload.eventData) {
    const text = payload.eventData.text as string | undefined;
    if (!text || !text.includes(conditions.keyword as string)) return false;
  }

  return true;
}

/** アクション実行 */
async function executeAction(
  db: D1Database,
  action: { type: string; params: Record<string, string> },
  payload: EventPayload,
  lineAccessToken?: string,
): Promise<void> {
  const friendId = payload.friendId;
  if (!friendId && action.type !== 'send_webhook') {
    throw new Error('friendId is required for this action');
  }

  switch (action.type) {
    case 'add_tag':
      await addTagToFriend(db, friendId!, action.params.tagId);
      break;

    case 'remove_tag':
      await removeTagFromFriend(db, friendId!, action.params.tagId);
      break;

    case 'start_scenario': {
      const existingScenario = await db
        .prepare(`SELECT id FROM friend_scenarios WHERE friend_id = ? AND scenario_id = ? AND status = 'active'`)
        .bind(friendId!, action.params.scenarioId)
        .first<{ id: string }>();
      if (!existingScenario) {
        await enrollFriendInScenario(db, friendId!, action.params.scenarioId);
      }
      break;
    }

    case 'send_message': {
      if (!lineAccessToken || !friendId) break;
      const friend = await db
        .prepare('SELECT line_user_id FROM friends WHERE id = ?')
        .bind(friendId)
        .first<{ line_user_id: string }>();
      if (!friend) break;
      const lineClient = new LineClient(lineAccessToken);
      const msgType = action.params.messageType || 'text';
      if (msgType === 'flex') {
        const contents = JSON.parse(action.params.content);
        await lineClient.pushMessage(friend.line_user_id, [
          { type: 'flex', altText: action.params.altText || extractFlexAltText(contents), contents },
        ]);
      } else {
        // Default: text message
        await lineClient.pushMessage(friend.line_user_id, [
          { type: 'text', text: action.params.content },
        ]);
      }
      break;
    }

    case 'send_webhook': {
      const url = action.params.url;
      if (url) {
        await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ friendId, ...payload.eventData }),
        });
      }
      break;
    }

    case 'switch_rich_menu': {
      if (!lineAccessToken || !friendId) break;
      const friend = await db
        .prepare('SELECT line_user_id FROM friends WHERE id = ?')
        .bind(friendId)
        .first<{ line_user_id: string }>();
      if (!friend) break;
      const lineClient = new LineClient(lineAccessToken);
      await lineClient.linkRichMenuToUser(friend.line_user_id, action.params.richMenuId);
      break;
    }

    case 'remove_rich_menu': {
      if (!lineAccessToken || !friendId) break;
      const friend = await db
        .prepare('SELECT line_user_id FROM friends WHERE id = ?')
        .bind(friendId)
        .first<{ line_user_id: string }>();
      if (!friend) break;
      const lineClient = new LineClient(lineAccessToken);
      await lineClient.unlinkRichMenuFromUser(friend.line_user_id);
      break;
    }

    case 'set_metadata': {
      if (!friendId) break;
      const existing = await db
        .prepare('SELECT metadata FROM friends WHERE id = ?')
        .bind(friendId)
        .first<{ metadata: string }>();
      const current = JSON.parse(existing?.metadata || '{}') as Record<string, unknown>;
      const patch = JSON.parse(action.params.data || '{}') as Record<string, unknown>;
      const merged = { ...current, ...patch };
      await db
        .prepare('UPDATE friends SET metadata = ?, updated_at = ? WHERE id = ?')
        .bind(JSON.stringify(merged), jstNow(), friendId)
        .run();
      break;
    }

    default:
      console.warn(`未知のアクションタイプ: ${action.type}`);
  }
}

/** 通知ルール処理 */
async function processNotifications(
  db: D1Database,
  eventType: string,
  payload: EventPayload,
  lineAccountId?: string | null,
  lineAccessToken?: string,
  chatworkApiToken?: string,
  chatworkDefaultRoomId?: string,
): Promise<void> {
  try {
    const allRules = await getActiveNotificationRulesByEvent(db, eventType);
    const rules = allRules.filter(
      (r) => !r.line_account_id || !lineAccountId || r.line_account_id === lineAccountId,
    );

    for (const rule of rules) {
      let channels: string[] = JSON.parse(rule.channels);
      // Guard against double-encoded JSON strings (e.g. "\"[\\\"webhook\\\"]\"")
      if (typeof channels === 'string') channels = JSON.parse(channels);

      const conditions = JSON.parse(rule.conditions || '{}') as Record<string, unknown>;

      // タグ条件チェック（message_received + tagName 指定時、カンマ区切りでOR判定）
      if (conditions.tagName && payload.friendId) {
        const tagNames = String(conditions.tagName).split(',').map(s => s.trim()).filter(Boolean);
        if (tagNames.length > 0) {
          const placeholders = tagNames.map(() => '?').join(',');
          const hasTag = await db
            .prepare(`SELECT 1 FROM friend_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.friend_id = ? AND t.name IN (${placeholders}) LIMIT 1`)
            .bind(payload.friendId, ...tagNames)
            .first();
          if (!hasTag) continue;
        }
      }

      // 店舗キー条件チェック（storeKey が設定されている場合）
      if (conditions.storeKey) {
        const ruleKey = conditions.storeKey as string;
        const eventStoreKey = payload.eventData?.storeKey as string | undefined;
        const eventStoreKeys = payload.eventData?.storeKeys as string[] | undefined;
        const matches =
          (eventStoreKey !== undefined && eventStoreKey === ruleKey) ||
          (Array.isArray(eventStoreKeys) && eventStoreKeys.includes(ruleKey));
        if (!matches) continue;
      }

      for (const channel of channels) {
        // message_received の自動キーワード応答はChatwork通知しない（スパム防止）
        if (channel === 'chatwork' && eventType === 'message_received' && payload.eventData?.isAutoKeyword) continue;

        const notifRecord = await createNotification(db, {
          ruleId: rule.id,
          eventType,
          title: `${rule.name}: ${eventType}`,
          body: JSON.stringify(payload),
          channel,
          metadata: JSON.stringify(payload.eventData ?? {}),
          lineAccountId: rule.line_account_id,
        });

        if (channel === 'chatwork') {
          const token = (conditions.chatworkApiToken as string | undefined) || chatworkApiToken;
          const roomId = (conditions.chatworkRoomId as string | undefined) || chatworkDefaultRoomId;
          if (!token || !roomId) continue;

          const toPrefix = conditions.chatworkToId
            ? (conditions.chatworkToId as string).split(',').map(id => `[To:${id.trim()}]`).join('') + '\n'
            : '';

          // ルートで組み立てた本文があれば使用し、なければ汎用フォーマット
          const prebuiltBody = payload.eventData?.chatworkBody as string | undefined;
          let msgBody: string;
          if (prebuiltBody) {
            msgBody = `${toPrefix}${prebuiltBody}`;
            // ルール条件 appendCustomerText: お客様へそのまま送れる文面を [code] で添える
            const customerText = payload.eventData?.customerText as string | undefined;
            if (conditions.appendCustomerText && customerText) {
              msgBody += `\n▼お客様への送信文（コピーして公式LINEのチャットから送信してください）\n[code]${customerText}[/code]`;
            }
          } else {
            let friendName = '';
            if (payload.friendId) {
              const fr = await db
                .prepare('SELECT display_name FROM friends WHERE id = ? LIMIT 1')
                .bind(payload.friendId)
                .first<{ display_name: string | null }>();
              friendName = fr?.display_name ?? '';
            }
            const messageText = payload.eventData?.text as string | undefined;
            msgBody = `${toPrefix}[info][title]${rule.name}[/title]イベント: ${eventType}${friendName ? `\nユーザー: ${friendName}` : ''}${messageText ? `\n内容: ${messageText}` : ''}[/info]`;
          }

          try {
            await sendChatworkMessage(token, roomId, msgBody);
            await updateNotificationStatus(db, notifRecord.id, 'sent');
          } catch (err) {
            console.error('Chatwork通知送信エラー:', err);
            await updateNotificationStatus(db, notifRecord.id, 'failed');
          }
        }

        if (channel === 'line' && lineAccessToken && conditions.lineGroupId) {
          try {
            const groupId = conditions.lineGroupId as string;

            // ルートで組み立てた本文があれば使用し、なければ汎用フォーマット
            const prebuiltLineText = payload.eventData?.lineText as string | undefined;
            let notifyText: string;
            if (prebuiltLineText) {
              notifyText = prebuiltLineText;
            } else {
              let friendName = '';
              if (payload.friendId) {
                const fr = await db
                  .prepare('SELECT display_name FROM friends WHERE id = ? LIMIT 1')
                  .bind(payload.friendId)
                  .first<{ display_name: string | null }>();
                friendName = fr?.display_name ?? '';
              }
              const messageText = payload.eventData?.text as string | undefined;
              notifyText = [
                `【${rule.name}】`,
                `イベント: ${eventType}`,
                friendName ? `ユーザー: ${friendName}` : '',
                messageText ? `内容: ${messageText}` : '',
              ].filter(Boolean).join('\n');
            }

            const lineClient = new LineClient(lineAccessToken);
            await lineClient.pushMessage(groupId, [{ type: 'text', text: notifyText }]);
          } catch (err) {
            console.error('LINE通知送信エラー:', err);
          }
        }
      }
    }
  } catch (err) {
    console.error('processNotifications error:', err);
  }
}
