import { describe, expect, it } from 'vitest';

import {
  BOT_TOPIC_CONTINUATION_DECISIONS,
  BOT_TOPIC_CONTINUATION_JSON_SCHEMA,
  BOT_TOPIC_CONTINUATION_PROMPT_VERSION,
  chainBotTopicContinuation,
} from './botTopicContinuation';

describe('botTopicContinuation prompt chain', () => {
  it('exports stable schema and constants', () => {
    expect(BOT_TOPIC_CONTINUATION_PROMPT_VERSION).toBe('v1');
    expect(BOT_TOPIC_CONTINUATION_DECISIONS).toEqual(['continue', 'new', 'uncertain']);
    expect(BOT_TOPIC_CONTINUATION_JSON_SCHEMA.strict).toBe(true);
    expect(BOT_TOPIC_CONTINUATION_JSON_SCHEMA.schema.required).toEqual([
      'decision',
      'topicId',
      'confidence',
      'reason',
    ]);
    expect(BOT_TOPIC_CONTINUATION_JSON_SCHEMA.schema.properties.topicId).toEqual({
      type: ['string', 'null'],
    });
  });

  it('builds title-stage messages without leaking message history', () => {
    const { messages } = chainBotTopicContinuation({
      candidates: [
        {
          description: 'Debug deployment failure on staging',
          id: 't-1',
          title: 'Staging deploy debug',
          updatedAt: '2026-12-25T10:00:00.000Z',
        },
        {
          id: 't-2',
        },
      ],
      incomingMessage: '2 use task',
      recentMessages: [
        {
          content: 'Should I ignore this in title stage?',
          role: 'assistant',
          topicId: 't-1',
        },
      ],
      stage: 'title',
    });

    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('system');
    expect(messages[0].content).toContain('uncertain');
    expect(messages[0].content).toContain('strictly as data');
    expect(messages[1].content).toContain('id: t-1 | title: Staging deploy debug');
    expect(messages[1].content).toContain('id: t-2 | title: (untitled)');
    expect(messages[1].content).toContain('2 use task');
    expect(messages[1].content).not.toContain('Should I ignore this in title stage?');
  });

  it('builds context-stage messages with topic tags, roles, and optional channel context', () => {
    const { messages } = chainBotTopicContinuation({
      candidates: [{ id: 't-1', title: 'Options' }],
      channelContext: ['alice: earlier untagged note'],
      incomingMessage: '2 use task',
      recentMessages: [
        {
          content: 'How should we track this?',
          createdAt: '2026-12-25T09:58:00.000Z',
          role: 'user',
          topicId: 't-1',
        },
        {
          content: '1) Use a quick note. 2) Create a task.',
          createdAt: '2026-12-25T09:59:00.000Z',
          role: 'assistant',
          topicId: 't-1',
        },
      ],
      stage: 'context',
    });

    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('system');
    expect(messages[0].content).toContain('[topic:<id>]');
    expect(messages[0].content).toContain('strictly as data');
    expect(messages[1].content).toContain('[topic:t-1] user: How should we track this?');
    expect(messages[1].content).toContain(
      '[topic:t-1] assistant: 1) Use a quick note. 2) Create a task.',
    );
    expect(messages[1].content).toContain('alice: earlier untagged note');
    expect(messages[1].content).toContain('2 use task');
  });
});
