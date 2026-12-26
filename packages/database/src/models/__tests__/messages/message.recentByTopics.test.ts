// @vitest-environment node
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getTestDB } from '../../../core/getTestDB';
import { messages, topics, users } from '../../../schemas';
import type { LobeChatDatabase } from '../../../type';
import { MessageModel } from '../../message';

const serverDB: LobeChatDatabase = await getTestDB();

const userId = 'msg-recent-by-topics-user';
const otherUserId = 'msg-recent-by-topics-other';

beforeEach(async () => {
  await serverDB.delete(users).where(eq(users.id, userId));
  await serverDB.delete(users).where(eq(users.id, otherUserId));
  await serverDB.insert(users).values([{ id: userId }, { id: otherUserId }]);
});

afterEach(async () => {
  await serverDB.delete(users).where(eq(users.id, userId));
  await serverDB.delete(users).where(eq(users.id, otherUserId));
});

describe('MessageModel.queryRecentMessagesByTopics', () => {
  it('returns [] immediately when topicIds is empty', async () => {
    const model = new MessageModel(serverDB, userId);
    expect(await model.queryRecentMessagesByTopics([])).toEqual([]);
  });

  it('returns recent user/assistant messages in chronological order, filtering blanks, other roles, and other users', async () => {
    await serverDB.insert(topics).values([
      { id: 't1', title: 'Topic 1', userId },
      { id: 't2', title: 'Topic 2', userId },
      { id: 't-other', title: 'Other', userId: otherUserId },
    ]);

    const base = Date.parse('2026-12-25T10:00:00.000Z');
    await serverDB.insert(messages).values([
      {
        content: '  first user  ',
        createdAt: new Date(base + 1000),
        id: 'm1',
        role: 'user',
        topicId: 't1',
        userId,
      },
      {
        content: 'tool output ignored',
        createdAt: new Date(base + 2000),
        id: 'm2',
        role: 'tool',
        topicId: 't1',
        userId,
      },
      {
        content: '   ',
        createdAt: new Date(base + 3000),
        id: 'm3',
        role: 'assistant',
        topicId: 't1',
        userId,
      },
      {
        content: 'first assistant',
        createdAt: new Date(base + 4000),
        id: 'm4',
        role: 'assistant',
        topicId: 't1',
        userId,
      },
      {
        content: 'other user secret',
        createdAt: new Date(base + 5000),
        id: 'm-other',
        role: 'user',
        topicId: 't-other',
        userId: otherUserId,
      },
      {
        content: 'second user',
        createdAt: new Date(base + 6000),
        id: 'm5',
        role: 'user',
        topicId: 't2',
        userId,
      },
      {
        content: 'second assistant',
        createdAt: new Date(base + 7000),
        id: 'm6',
        role: 'assistant',
        topicId: 't2',
        userId,
      },
    ]);

    const model = new MessageModel(serverDB, userId);
    const result = await model.queryRecentMessagesByTopics(['t1', 't2', 't-other'], { limit: 10 });

    expect(
      result.map((r) => ({ content: r.content, id: r.id, role: r.role, topicId: r.topicId })),
    ).toEqual([
      { content: 'first user', id: 'm1', role: 'user', topicId: 't1' },
      { content: 'first assistant', id: 'm4', role: 'assistant', topicId: 't1' },
      { content: 'second user', id: 'm5', role: 'user', topicId: 't2' },
      { content: 'second assistant', id: 'm6', role: 'assistant', topicId: 't2' },
    ]);
  });

  it('caps to limit taking the newest rows and reversing to oldest-first', async () => {
    await serverDB.insert(topics).values([{ id: 't1', title: 'Topic 1', userId }]);

    const base = Date.parse('2026-12-25T10:00:00.000Z');
    await serverDB.insert(messages).values(
      Array.from({ length: 7 }, (_, i) => ({
        content: `msg-${i + 1}`,
        createdAt: new Date(base + (i + 1) * 1000),
        id: `m-${i + 1}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        topicId: 't1',
        userId,
      })),
    );

    const model = new MessageModel(serverDB, userId);
    const result = await model.queryRecentMessagesByTopics(['t1'], { limit: 5 });

    expect(result.map((r) => r.id)).toEqual(['m-3', 'm-4', 'm-5', 'm-6', 'm-7']);
  });
});
