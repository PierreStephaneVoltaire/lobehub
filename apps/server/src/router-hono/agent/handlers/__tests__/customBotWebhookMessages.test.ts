// @vitest-environment node
import { createHmac } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as CursorWindowModule from '@/database/models/message/cursorWindow';

interface MockMessageRow {
  content: string | null;
  createdAtIso: string;
  id: string;
  role: string;
}

const mocks = vi.hoisted(() => {
  const state = {
    pendingCursor: undefined as { createdAt: string; id: string } | undefined,
    rows: [] as MockMessageRow[],
  };
  return {
    findByIds: vi.fn(),
    findEnabledByPlatformAndAppId: vi.fn(),
    findRecentByBotThread: vi.fn(),
    limit: vi.fn(),
    messageStrictlyBefore: vi.fn((cursor: { createdAt: string; id: string }) => {
      state.pendingCursor = cursor;
      return { cursor, type: 'strictly_before' };
    }),
    orderBy: vi.fn(),
    select: vi.fn(),
    state,
    where: vi.fn(),
  };
});

const parseTimestampMicros = (iso: string): bigint => {
  const match = iso.match(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?Z$/);
  if (!match) throw new Error(`Invalid ISO timestamp: ${iso}`);
  const ms = BigInt(Date.parse(`${match[1]}Z`));
  const frac = (match[2] ?? '').padEnd(6, '0');
  return ms * 1000n + BigInt(frac);
};

const createMockDB = () => ({
  select: (fields: unknown) => {
    mocks.select(fields);
    return {
      from: () => ({
        where: (condition: unknown) => {
          mocks.where(condition);
          const cursorForThisQuery = mocks.state.pendingCursor;
          mocks.state.pendingCursor = undefined;
          return {
            orderBy: (...args: unknown[]) => {
              mocks.orderBy(...args);
              return {
                limit: async (count: number) => {
                  mocks.limit(count);
                  const filtered = cursorForThisQuery
                    ? mocks.state.rows.filter((row) => {
                        const rowTs = parseTimestampMicros(row.createdAtIso);
                        const cursorTs = parseTimestampMicros(cursorForThisQuery.createdAt);
                        return (
                          rowTs < cursorTs || (rowTs === cursorTs && row.id < cursorForThisQuery.id)
                        );
                      })
                    : mocks.state.rows;
                  return filtered
                    .slice()
                    .sort((a, b) => {
                      const diff =
                        parseTimestampMicros(b.createdAtIso) - parseTimestampMicros(a.createdAtIso);
                      if (diff !== 0n) return diff > 0n ? 1 : -1;
                      return b.id.localeCompare(a.id);
                    })
                    .slice(0, count);
                },
              };
            },
          };
        },
      }),
    };
  },
});

const mockDB = createMockDB();

vi.mock('@/database/core/db-adaptor', () => ({ getServerDB: async () => mockDB }));
vi.mock('@/database/models/agentBotProvider', () => ({
  AgentBotProviderModel: {
    findByIds: mocks.findByIds,
    findEnabledByPlatformAndAppId: mocks.findEnabledByPlatformAndAppId,
  },
}));
vi.mock('@/database/models/topic', () => ({
  TopicModel: class {
    findRecentByBotThread = mocks.findRecentByBotThread;
  },
}));
vi.mock('@/database/models/message/cursorWindow', async (importOriginal) => {
  const actual = await importOriginal<typeof CursorWindowModule>();
  return {
    ...actual,
    messageStrictlyBefore: mocks.messageStrictlyBefore,
  };
});
vi.mock('@/server/modules/KeyVaultsEncrypt', () => ({
  KeyVaultsGateKeeper: { initWithEnvKey: async () => ({}) },
}));

const { customBotWebhookMessages } = await import('../customBotWebhook');

const SECRET = 's'.repeat(40);
const NOW = Math.floor(Date.now() / 1000);
const BASE_PATH = '/api/agent/webhooks/custom/my-bot/messages';

const encodeCursor = (cursor: { createdAt: string; id: string }) =>
  Buffer.from(JSON.stringify(cursor)).toString('base64url');

const signedContext = (
  query: string,
  options: {
    botId?: string;
    path?: string;
    signature?: string | null;
    timestamp?: string | null;
  } = {},
) => {
  const path = options.path ?? BASE_PATH;
  const search = query ? `?${query}` : '';
  const url = `https://lobehub.test${path}${search}`;
  const timestamp = options.timestamp === undefined ? String(NOW) : options.timestamp;
  const signature =
    options.signature === undefined
      ? `v1=${createHmac('sha256', SECRET).update(`${timestamp}.${path}${search}`).digest('hex')}`
      : options.signature;
  const headers: Record<string, string> = {};
  if (signature !== null) headers['X-LobeHub-Signature'] = signature;
  if (timestamp !== null) headers['X-LobeHub-Timestamp'] = timestamp;
  const request = new Request(url, { headers });
  return {
    json: (body: unknown, status = 200) => Response.json(body, { status }),
    req: {
      header: (name: string) => request.headers.get(name),
      param: () => options.botId ?? 'my-bot',
      raw: request,
      url,
    },
  } as any;
};

beforeEach(() => {
  mocks.findByIds.mockReset();
  mocks.findEnabledByPlatformAndAppId.mockReset();
  mocks.findRecentByBotThread.mockReset();
  mocks.select.mockReset();
  mocks.where.mockReset();
  mocks.orderBy.mockReset();
  mocks.limit.mockReset();
  mocks.messageStrictlyBefore.mockClear();
  mocks.state.pendingCursor = undefined;
  mocks.state.rows = [];
  mocks.findEnabledByPlatformAndAppId.mockResolvedValue({
    agentId: 'agent-1',
    credentials: { signingSecret: SECRET },
    userId: 'user-1',
  });
  mocks.findRecentByBotThread.mockResolvedValue([]);
});

describe('customBotWebhookMessages', () => {
  it('accepts a valid signature and returns an empty history when no topic exists', async () => {
    const res = await customBotWebhookMessages(signedContext('conversationId=chat-1'));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      botId: 'my-bot',
      messages: [],
      nextBefore: null,
      ok: true,
      topicId: null,
    });
    expect(mocks.findEnabledByPlatformAndAppId).toHaveBeenCalledWith(
      expect.anything(),
      'webhook',
      'my-bot',
      expect.anything(),
    );
  });

  it.each([
    ['invalid signature', { signature: 'v1=bad' }],
    ['expired timestamp', { timestamp: String(NOW - 301) }],
    ['missing signature', { signature: null }],
    ['missing timestamp', { timestamp: null }],
  ])('returns 401 for %s', async (_label, options) => {
    const res = await customBotWebhookMessages(signedContext('conversationId=chat-1', options));

    expect(res.status).toBe(401);
  });

  it('returns 401 for invalid signature even when conversationId is missing', async () => {
    const res = await customBotWebhookMessages(signedContext('', { signature: 'v1=bad' }));

    expect(res.status).toBe(401);
  });

  it.each([
    ['missing credentials', { credentials: undefined }],
    ['missing signingSecret', { credentials: {} }],
  ])('returns 401 when provider has %s', async (_label, override) => {
    mocks.findEnabledByPlatformAndAppId.mockResolvedValue({
      agentId: 'agent-1',
      userId: 'user-1',
      ...override,
    });

    const res = await customBotWebhookMessages(signedContext('conversationId=chat-1'));

    expect(res.status).toBe(401);
  });

  it('returns 404 for an unknown REST bot id (UUID)', async () => {
    const uuid = '3f2b6c1e-8d4a-4b6e-9c1f-2a7d5e8b9c0d';
    mocks.findByIds.mockResolvedValue([]);

    const res = await customBotWebhookMessages(
      signedContext('conversationId=chat-1', {
        botId: uuid,
        path: `/api/agent/webhooks/custom/${uuid}/messages`,
      }),
    );

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: 'bot_not_found' });
  });

  it('returns 404 for an unknown non-UUID applicationId', async () => {
    mocks.findEnabledByPlatformAndAppId.mockResolvedValue(null);

    const res = await customBotWebhookMessages(signedContext('conversationId=chat-1'));

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: 'bot_not_found' });
  });

  it('returns 404 for a non-webhook platform UUID', async () => {
    const uuid = '3f2b6c1e-8d4a-4b6e-9c1f-2a7d5e8b9c0d';
    mocks.findByIds.mockResolvedValue([{ applicationId: '123', platform: 'telegram' }]);

    const res = await customBotWebhookMessages(
      signedContext('conversationId=chat-1', {
        botId: uuid,
        path: `/api/agent/webhooks/custom/${uuid}/messages`,
      }),
    );

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: 'bot_not_found' });
  });

  it.each([
    ['missing conversationId', ''],
    ['blank conversationId', 'conversationId=%20%20'],
    ['blank limit', 'conversationId=chat-1&limit='],
    ['non-integer limit', 'conversationId=chat-1&limit=1.5'],
    ['non-numeric limit', 'conversationId=chat-1&limit=abc'],
    ['limit below range', 'conversationId=chat-1&limit=0'],
    ['limit above range', 'conversationId=chat-1&limit=201'],
    ['invalid isDirect', 'conversationId=chat-1&isDirect=yes'],
    ['invalid before base64 json', 'conversationId=chat-1&before=not-valid-json'],
    [
      'non-ISO createdAt in before',
      `conversationId=chat-1&before=${encodeURIComponent(
        encodeCursor({ createdAt: 'Dec 27 2026', id: 'msg-1' }),
      )}`,
    ],
    [
      'missing id in before',
      `conversationId=chat-1&before=${encodeURIComponent(
        encodeCursor({ createdAt: '2026-12-27T00:00:00.000000Z', id: '' }),
      )}`,
    ],
  ])('returns 400 for %s', async (_label, query) => {
    const res = await customBotWebhookMessages(signedContext(query));

    expect(res.status).toBe(400);
  });

  it('paginates populated history across pages with no drops or duplicates', async () => {
    mocks.findRecentByBotThread.mockResolvedValue([{ id: 'topic-1' }]);
    mocks.state.rows = [
      { content: 'm1', createdAtIso: '2026-12-27T00:00:01.000000Z', id: 'msg-1', role: 'user' },
      {
        content: 'm2',
        createdAtIso: '2026-12-27T00:00:02.000000Z',
        id: 'msg-2',
        role: 'assistant',
      },
      { content: 'm3', createdAtIso: '2026-12-27T00:00:03.000000Z', id: 'msg-3', role: 'user' },
      {
        content: 'm4',
        createdAtIso: '2026-12-27T00:00:04.000000Z',
        id: 'msg-4',
        role: 'assistant',
      },
      { content: 'm5', createdAtIso: '2026-12-27T00:00:05.000000Z', id: 'msg-5', role: 'user' },
    ];

    const page1Res = await customBotWebhookMessages(signedContext('conversationId=chat-1&limit=2'));
    const page1 = await page1Res.json();
    expect(page1Res.status).toBe(200);
    expect(page1.topicId).toBe('topic-1');
    expect(page1.messages.map((m: MockMessageRow) => m.id)).toEqual(['msg-4', 'msg-5']);
    expect(page1.nextBefore).toBe(
      encodeCursor({ createdAt: '2026-12-27T00:00:04.000000Z', id: 'msg-4' }),
    );
    expect(mocks.limit).toHaveBeenLastCalledWith(3);

    const page2Res = await customBotWebhookMessages(
      signedContext(`conversationId=chat-1&limit=2&before=${encodeURIComponent(page1.nextBefore)}`),
    );
    const page2 = await page2Res.json();
    expect(page2Res.status).toBe(200);
    expect(page2.messages.map((m: MockMessageRow) => m.id)).toEqual(['msg-2', 'msg-3']);
    expect(page2.nextBefore).toBe(
      encodeCursor({ createdAt: '2026-12-27T00:00:02.000000Z', id: 'msg-2' }),
    );
    expect(mocks.messageStrictlyBefore).toHaveBeenLastCalledWith({
      createdAt: '2026-12-27T00:00:04.000000Z',
      id: 'msg-4',
    });

    const page3Res = await customBotWebhookMessages(
      signedContext(`conversationId=chat-1&limit=2&before=${encodeURIComponent(page2.nextBefore)}`),
    );
    const page3 = await page3Res.json();
    expect(page3Res.status).toBe(200);
    expect(page3.messages.map((m: MockMessageRow) => m.id)).toEqual(['msg-1']);
    expect(page3.nextBefore).toBeNull();

    const collectedIds = [...page3.messages, ...page2.messages, ...page1.messages].map(
      (m: MockMessageRow) => m.id,
    );
    expect(collectedIds).toEqual(['msg-1', 'msg-2', 'msg-3', 'msg-4', 'msg-5']);
    expect(new Set(collectedIds).size).toBe(5);
  });

  it('preserves microsecond timestamps in the pagination cursor without truncating to milliseconds', async () => {
    mocks.findRecentByBotThread.mockResolvedValue([{ id: 'topic-1' }]);
    mocks.state.rows = [
      { content: 'older', createdAtIso: '2026-12-27T00:00:00.123100Z', id: 'msg-a', role: 'user' },
      {
        content: 'newer',
        createdAtIso: '2026-12-27T00:00:00.123456Z',
        id: 'msg-b',
        role: 'assistant',
      },
    ];

    const page1Res = await customBotWebhookMessages(signedContext('conversationId=chat-1&limit=1'));
    const page1 = await page1Res.json();
    expect(page1Res.status).toBe(200);
    expect(page1.messages).toEqual([
      {
        content: 'newer',
        createdAt: '2026-12-27T00:00:00.123456Z',
        id: 'msg-b',
        role: 'assistant',
      },
    ]);
    expect(page1.nextBefore).toBe(
      encodeCursor({ createdAt: '2026-12-27T00:00:00.123456Z', id: 'msg-b' }),
    );

    const page2Res = await customBotWebhookMessages(
      signedContext(`conversationId=chat-1&limit=1&before=${encodeURIComponent(page1.nextBefore)}`),
    );
    const page2 = await page2Res.json();
    expect(page2Res.status).toBe(200);
    expect(page2.messages).toEqual([
      {
        content: 'older',
        createdAt: '2026-12-27T00:00:00.123100Z',
        id: 'msg-a',
        role: 'user',
      },
    ]);
    expect(page2.nextBefore).toBeNull();
    expect(mocks.messageStrictlyBefore).toHaveBeenLastCalledWith({
      createdAt: '2026-12-27T00:00:00.123456Z',
      id: 'msg-b',
    });
  });
});
