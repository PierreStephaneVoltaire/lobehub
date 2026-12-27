import debug from 'debug';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { Context } from 'hono';

import { getServerDB } from '@/database/core/db-adaptor';
import { AgentBotProviderModel } from '@/database/models/agentBotProvider';
import { createdAtIso, messageStrictlyBefore } from '@/database/models/message/cursorWindow';
import { TopicModel } from '@/database/models/topic';
import { messages } from '@/database/schemas/message';
import { KeyVaultsGateKeeper } from '@/server/modules/KeyVaultsEncrypt';
import { getBotMessageRouter } from '@/server/services/bot';
import {
  BOT_WEBHOOK_HEADERS,
  encodeWebhookThreadId,
  WEBHOOK_PLATFORM_ID,
} from '@/server/services/bot/platforms/webhook/protocol';
import { verifyInboundSignature } from '@/server/services/bot/platforms/webhook/signature';
import { after } from '@/server/utils/scheduleAfterResponse';

const log = debug('lobe-server:bot:custom-webhook-route');

const UUID_RE = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const ISO_UTC_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/;

/**
 * The bot a `{botId}` names: the bot's REST id (`/api/v1/bots/{id}`) or its Bot ID (the
 * application id chosen when it was created). `undefined` when the id names a bot on
 * another platform — that bot does not speak this protocol.
 */
const resolveApplicationId = async (botId: string): Promise<string | undefined> => {
  if (!UUID_RE.test(botId)) return botId;

  const [row] = await AgentBotProviderModel.findByIds(await getServerDB(), [botId]);
  if (!row) return undefined;
  return row.platform === WEBHOOK_PLATFORM_ID ? row.applicationId : undefined;
};

const encodeCursor = (cursor: { createdAt: string; id: string } | null) =>
  cursor ? Buffer.from(JSON.stringify(cursor)).toString('base64url') : null;

const decodeCursor = (value: string | null): { createdAt: string; id: string } | null => {
  if (!value) return null;
  try {
    const cursor = JSON.parse(Buffer.from(value, 'base64url').toString());
    if (
      !cursor ||
      typeof cursor !== 'object' ||
      typeof cursor.createdAt !== 'string' ||
      !ISO_UTC_RE.test(cursor.createdAt) ||
      !Number.isFinite(Date.parse(cursor.createdAt)) ||
      typeof cursor.id !== 'string' ||
      !cursor.id
    )
      return null;
    return cursor;
  } catch {
    return null;
  }
};

export async function customBotWebhookMessages(c: Context): Promise<Response> {
  const botId = c.req.param('botId');
  if (!botId) return c.json({ error: 'bot_id_required' }, 400);

  const url = new URL(c.req.url);
  const applicationId = await resolveApplicationId(botId);
  if (!applicationId) return c.json({ error: 'bot_not_found' }, 404);

  const serverDB = await getServerDB();
  const gateKeeper = await KeyVaultsGateKeeper.initWithEnvKey();
  const provider = await AgentBotProviderModel.findEnabledByPlatformAndAppId(
    serverDB,
    WEBHOOK_PLATFORM_ID,
    applicationId,
    gateKeeper,
  );
  if (!provider) return c.json({ error: 'bot_not_found' }, 404);

  const signature = verifyInboundSignature({
    body: `${url.pathname}${url.search}`,
    secret:
      typeof provider.credentials?.signingSecret === 'string'
        ? provider.credentials.signingSecret
        : '',
    signature: c.req.header(BOT_WEBHOOK_HEADERS.signature),
    timestamp: c.req.header(BOT_WEBHOOK_HEADERS.timestamp),
  });
  if (!signature.ok) return c.json({ error: signature.reason }, 401);

  const conversationId = url.searchParams.get('conversationId');
  if (!conversationId?.trim()) return c.json({ error: 'conversation_id_required' }, 400);
  const limitValue = url.searchParams.get('limit');
  const limit = limitValue === null ? 50 : Number(limitValue);
  if (
    (limitValue !== null && !limitValue.trim()) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 200
  )
    return c.json({ error: 'invalid_limit' }, 400);
  const isDirectValue = url.searchParams.get('isDirect');
  if (isDirectValue !== null && isDirectValue !== 'true' && isDirectValue !== 'false')
    return c.json({ error: 'invalid_is_direct' }, 400);
  const before = url.searchParams.get('before');
  const cursor = decodeCursor(before);
  if (before && !cursor) return c.json({ error: 'invalid_before' }, 400);

  const threadId = encodeWebhookThreadId({
    botId: applicationId,
    conversationId,
    isDirect: isDirectValue === null || isDirectValue === 'true',
    threadId: url.searchParams.get('threadId') ?? undefined,
  });
  const topics = await new TopicModel(serverDB, provider.userId).findRecentByBotThread(threadId, {
    limit: 1,
  });
  const topicId = topics[0]?.id ?? null;
  if (!topicId)
    return c.json({ ok: true, botId, threadId, topicId: null, messages: [], nextBefore: null });

  const conditions = [
    eq(messages.userId, provider.userId),
    eq(messages.topicId, topicId),
    isNull(messages.deletedAt),
    isNull(messages.threadId),
    isNull(messages.messageGroupId),
  ];
  if (cursor) {
    const olderThanCursor = messageStrictlyBefore(cursor);
    if (olderThanCursor) conditions.push(olderThanCursor);
  }
  const rows = await serverDB
    .select({
      content: messages.content,
      createdAtIso,
      id: messages.id,
      role: messages.role,
    })
    .from(messages)
    .where(and(...conditions))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(limit + 1);
  const hasMore = rows.length > limit;
  const selected = rows.slice(0, limit).reverse();
  const output = selected.map(({ createdAtIso: createdAt, id, role, content }) => ({
    content,
    createdAt,
    id,
    role,
  }));
  return c.json({
    ok: true,
    botId,
    threadId,
    topicId,
    messages: output,
    nextBefore: hasMore
      ? encodeCursor({ createdAt: selected[0].createdAtIso, id: selected[0].id })
      : null,
  });
}

/**
 * POST /api/agent/webhooks/custom/:botId — inbound messages for a custom webhook bot.
 *
 * Unauthenticated at this layer on purpose: the request is signed with the bot's
 * secret, and the adapter refuses anything whose `X-LobeHub-Signature` does not
 * verify (see `platforms/webhook/protocol-spec.md`).
 */
export async function customBotWebhook(c: Context): Promise<Response> {
  const botId = c.req.param('botId');
  if (!botId) return c.json({ error: 'bot_id_required' }, 400);

  const applicationId = await resolveApplicationId(botId);
  if (!applicationId) return c.json({ error: 'bot_not_found' }, 404);

  log('Received custom webhook: botId=%s, appId=%s', botId, applicationId);

  const handler = getBotMessageRouter().getWebhookHandler(WEBHOOK_PLATFORM_ID, applicationId);
  return handler(c.req.raw, { waitUntil: (task) => after(() => task) });
}
