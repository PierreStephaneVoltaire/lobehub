import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createClient,
  createMessage,
  createThread,
  FAKE_DB,
  THREAD_ID,
  USER_ID,
} from './testUtils';

const mockFindRecentByBotThread = vi.hoisted(() => vi.fn());
const mockQueryRecentMessagesByTopics = vi.hoisted(() => vi.fn());
const mockGenerateObject = vi.hoisted(() => vi.fn());
const mockGetUserSettings = vi.hoisted(() => vi.fn());
const mockResolveSystemAgentModelConfig = vi.hoisted(() => vi.fn());

vi.mock('@/database/models/topic', () => ({
  TopicModel: vi.fn().mockImplementation(function () {
    return {
      findRecentByBotThread: mockFindRecentByBotThread,
    };
  }),
}));

vi.mock('@/database/models/message', () => ({
  MessageModel: vi.fn().mockImplementation(function () {
    return {
      queryRecentMessagesByTopics: mockQueryRecentMessagesByTopics,
    };
  }),
}));

vi.mock('@/database/models/user', () => ({
  UserModel: vi.fn().mockImplementation(function () {
    return {
      getUserSettings: mockGetUserSettings,
    };
  }),
}));

vi.mock('@/server/services/aiGeneration', () => ({
  AiGenerationService: vi.fn().mockImplementation(function () {
    return {
      generateObject: mockGenerateObject,
    };
  }),
}));

vi.mock('@/server/services/systemAgent/modelConfig', () => ({
  resolveSystemAgentModelConfig: mockResolveSystemAgentModelConfig,
}));

const { CLASSIFIER_TIMEOUT_MS, FALLBACK_CONTEXT_MESSAGE_LIMIT, resolveTopicContinuation } =
  await import('./topicContinuation');

const makeTopic = (id: string, overrides: Record<string, unknown> = {}) => ({
  agentId: 'agent-1',
  description: undefined,
  id,
  title: `Topic ${id}`,
  updatedAt: new Date('2026-12-25T10:00:00.000Z'),
  ...overrides,
});

const makeMessage = (text: string) => ({ ...createMessage(), text });

const makeHistory = (count: number, topicId = 'topic-1') =>
  Array.from({ length: count }, (_, idx) => ({
    content: idx === count - 1 ? '1) Use a note. 2) Use a task.' : `History message ${idx + 1}`,
    createdAt: new Date(Date.parse('2026-12-25T09:50:00.000Z') + idx * 60_000),
    id: `msg-${idx + 1}`,
    role: (idx === count - 1 ? 'assistant' : idx % 2 === 0 ? 'user' : 'assistant') as
      'assistant' | 'user',
    topicId,
  }));

describe('resolveTopicContinuation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetUserSettings.mockResolvedValue({
      systemAgent: { topic: { model: 'gpt-4o-mini', provider: 'openai' } },
    });
    mockResolveSystemAgentModelConfig.mockResolvedValue({
      model: 'gpt-4o-mini',
      provider: 'openai',
    });
    mockQueryRecentMessagesByTopics.mockResolvedValue([]);
  });

  it('returns new with 0 LLM calls when there are no candidate topics for the agent', async () => {
    mockFindRecentByBotThread.mockResolvedValue([
      makeTopic('other-agent-topic', { agentId: 'agent-2' }),
    ]);

    const result = await resolveTopicContinuation({
      agentId: 'agent-1',
      db: FAKE_DB,
      message: makeMessage('2 use task'),
      platformThreadId: THREAD_ID,
      userId: USER_ID,
    });

    expect(result).toEqual({ action: 'new', reason: 'no_candidates' });
    expect(mockGenerateObject).not.toHaveBeenCalled();
    expect(mockQueryRecentMessagesByTopics).not.toHaveBeenCalled();
  });

  it('short-circuits on Stage 1 title match with high confidence and skips Stage 2', async () => {
    mockFindRecentByBotThread.mockResolvedValue([
      makeTopic('topic-deploy', {
        description: 'Investigating staging deployment rollback',
        title: 'Staging deploy rollback',
      }),
    ]);
    mockGenerateObject.mockResolvedValueOnce({
      confidence: 0.91,
      decision: 'continue',
      reason: 'Matches staging deploy rollback topic',
      topicId: 'topic-deploy',
    });

    const result = await resolveTopicContinuation({
      agentId: 'agent-1',
      db: FAKE_DB,
      message: makeMessage('Did the staging deploy rollback finish?'),
      platformThreadId: THREAD_ID,
      userId: USER_ID,
    });

    expect(result).toEqual({
      action: 'continue',
      confidence: 0.91,
      reason: 'Matches staging deploy rollback topic',
      stage: 'title',
      topicId: 'topic-deploy',
    });
    expect(mockGenerateObject).toHaveBeenCalledTimes(1);
    expect(mockQueryRecentMessagesByTopics).not.toHaveBeenCalled();
  });

  it('falls through from uncertain Stage 1 title match to Stage 2 with >=5 messages of context', async () => {
    mockFindRecentByBotThread.mockResolvedValue([
      makeTopic('topic-1', { title: 'Tracking options' }),
      makeTopic('topic-2', {
        title: 'Unrelated topic',
        updatedAt: new Date('2026-12-25T08:00:00.000Z'),
      }),
    ]);
    mockGenerateObject
      .mockResolvedValueOnce({
        confidence: 0.4,
        decision: 'uncertain',
        reason: 'Short reply is ambiguous from title alone',
        topicId: null,
      })
      .mockResolvedValueOnce({
        confidence: 0.88,
        decision: 'continue',
        reason: 'Selects option 2 from the assistant list',
        topicId: 'topic-1',
      });
    mockQueryRecentMessagesByTopics.mockResolvedValue(makeHistory(5, 'topic-1'));

    const result = await resolveTopicContinuation({
      agentId: 'agent-1',
      db: FAKE_DB,
      message: makeMessage('2 use task'),
      platformThreadId: THREAD_ID,
      userId: USER_ID,
    });

    expect(result).toEqual({
      action: 'continue',
      confidence: 0.88,
      reason: 'Selects option 2 from the assistant list',
      stage: 'context',
      topicId: 'topic-1',
    });
    expect(mockQueryRecentMessagesByTopics).toHaveBeenCalledWith(['topic-1', 'topic-2'], {
      limit: FALLBACK_CONTEXT_MESSAGE_LIMIT,
    });
    expect(mockGenerateObject).toHaveBeenCalledTimes(2);
    const stage2Messages = mockGenerateObject.mock.calls[1][0].messages;
    expect(stage2Messages[1].content).toContain(
      '[topic:topic-1] assistant: 1) Use a note. 2) Use a task.',
    );
  });

  it('never creates a new topic from Stage 1 decision=new alone and verifies in Stage 2', async () => {
    mockFindRecentByBotThread.mockResolvedValue([makeTopic('topic-1', { title: 'Old title' })]);
    mockGenerateObject
      .mockResolvedValueOnce({
        confidence: 0.9,
        decision: 'new',
        reason: 'Title does not mention task',
        topicId: null,
      })
      .mockResolvedValueOnce({
        confidence: 0.82,
        decision: 'continue',
        reason: 'Directly answers latest question',
        topicId: 'topic-1',
      });
    mockQueryRecentMessagesByTopics.mockResolvedValue(makeHistory(5, 'topic-1'));

    const result = await resolveTopicContinuation({
      agentId: 'agent-1',
      db: FAKE_DB,
      message: makeMessage('2 use task'),
      platformThreadId: THREAD_ID,
      userId: USER_ID,
    });

    expect(result.action).toBe('continue');
    if (result.action === 'continue') {
      expect(result.stage).toBe('context');
      expect(result.topicId).toBe('topic-1');
    }
    expect(mockGenerateObject).toHaveBeenCalledTimes(2);
  });

  it('skips Stage 1 when all candidate titles and descriptions are blank and goes straight to Stage 2', async () => {
    mockFindRecentByBotThread.mockResolvedValue([
      makeTopic('topic-blank', { description: '   ', title: '' }),
    ]);
    mockQueryRecentMessagesByTopics.mockResolvedValue(makeHistory(6, 'topic-blank'));
    mockGenerateObject.mockResolvedValueOnce({
      confidence: 0.79,
      decision: 'continue',
      reason: 'Matches recent history',
      topicId: 'topic-blank',
    });

    const result = await resolveTopicContinuation({
      agentId: 'agent-1',
      db: FAKE_DB,
      message: makeMessage('1'),
      platformThreadId: THREAD_ID,
      userId: USER_ID,
    });

    expect(result.action).toBe('continue');
    expect(mockGenerateObject).toHaveBeenCalledTimes(1);
    const stage2Messages = mockGenerateObject.mock.calls[0][0].messages;
    expect(stage2Messages[1].content).toContain('[topic:topic-blank]');
  });

  it('supplements untagged channel context via adapter.fetchMessages when DB returns <5 messages', async () => {
    mockFindRecentByBotThread.mockResolvedValue([makeTopic('topic-1', { title: '' })]);
    mockQueryRecentMessagesByTopics.mockResolvedValue(makeHistory(2, 'topic-1'));
    mockGenerateObject.mockResolvedValueOnce({
      confidence: 0.85,
      decision: 'continue',
      reason: 'Context confirms continuation',
      topicId: 'topic-1',
    });

    const thread = createThread();
    const incoming = makeMessage('2 use task');
    (thread.adapter as any).fetchMessages = vi.fn().mockResolvedValue({
      messages: [
        { author: { fullName: 'Alice' }, id: 'ch-1', text: 'earlier note' },
        { author: { fullName: 'Bot', isBot: true }, id: 'ch-2', text: '1) note 2) task' },
        { author: { fullName: 'Alice' }, id: incoming.id, text: '2 use task' },
      ],
    });

    const result = await resolveTopicContinuation({
      agentId: 'agent-1',
      client: createClient(),
      db: FAKE_DB,
      message: incoming,
      platformThreadId: THREAD_ID,
      thread,
      userId: USER_ID,
    });

    expect(result.action).toBe('continue');
    expect((thread.adapter as any).fetchMessages).toHaveBeenCalledWith(thread.id, { limit: 6 });
    const userPrompt = mockGenerateObject.mock.calls[0][0].messages[1].content;
    expect(userPrompt).toContain('Additional untagged channel context');
    expect(userPrompt).toContain('Alice: earlier note');
    expect(userPrompt).not.toContain('Alice: 2 use task');
  });

  it('returns new when Stage 2 classifies an unrelated message as new', async () => {
    mockFindRecentByBotThread.mockResolvedValue([makeTopic('topic-1', { title: 'CSS layout' })]);
    mockGenerateObject
      .mockResolvedValueOnce({
        confidence: 0.3,
        decision: 'uncertain',
        reason: 'Unclear from title',
        topicId: null,
      })
      .mockResolvedValueOnce({
        confidence: 0.92,
        decision: 'new',
        reason: 'Unrelated subject',
        topicId: null,
      });
    mockQueryRecentMessagesByTopics.mockResolvedValue(makeHistory(5, 'topic-1'));

    const result = await resolveTopicContinuation({
      agentId: 'agent-1',
      db: FAKE_DB,
      message: makeMessage('What is the weather in Tokyo tomorrow?'),
      platformThreadId: THREAD_ID,
      userId: USER_ID,
    });

    expect(result).toEqual({ action: 'new', reason: 'Unrelated subject' });
  });

  it('fails open to new on hallucinated topicId, Stage 1 error, and timeout', async () => {
    // 1. Hallucinated topicId in Stage 2
    mockFindRecentByBotThread.mockResolvedValue([makeTopic('topic-1', { title: '' })]);
    mockQueryRecentMessagesByTopics.mockResolvedValue(makeHistory(5, 'topic-1'));
    mockGenerateObject.mockResolvedValueOnce({
      confidence: 0.95,
      decision: 'continue',
      reason: 'Hallucinated',
      topicId: 'topic-does-not-exist',
    });

    const hallucinated = await resolveTopicContinuation({
      agentId: 'agent-1',
      db: FAKE_DB,
      message: makeMessage('yes'),
      platformThreadId: THREAD_ID,
      userId: USER_ID,
    });
    expect(hallucinated).toEqual({ action: 'new', reason: 'invalid_topic_id' });

    // 2. Stage 1 error
    mockFindRecentByBotThread.mockResolvedValue([makeTopic('topic-1', { title: 'Deploy' })]);
    mockGenerateObject.mockRejectedValueOnce(new Error('LLM unavailable'));

    const stage1Err = await resolveTopicContinuation({
      agentId: 'agent-1',
      db: FAKE_DB,
      message: makeMessage('deploy status'),
      platformThreadId: THREAD_ID,
      userId: USER_ID,
    });
    expect(stage1Err).toEqual({ action: 'new', reason: 'stage1_classifier_error' });

    // 3. Stage 2 timeout
    vi.useFakeTimers();
    try {
      mockFindRecentByBotThread.mockResolvedValue([makeTopic('topic-1', { title: '' })]);
      mockQueryRecentMessagesByTopics.mockResolvedValue(makeHistory(5, 'topic-1'));
      mockGenerateObject.mockImplementationOnce(
        (_input: unknown, opts: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            opts.signal.addEventListener('abort', () => reject(opts.signal.reason));
          }),
      );

      const pending = resolveTopicContinuation({
        agentId: 'agent-1',
        db: FAKE_DB,
        message: makeMessage('1'),
        platformThreadId: THREAD_ID,
        userId: USER_ID,
      });
      await vi.advanceTimersByTimeAsync(CLASSIFIER_TIMEOUT_MS + 10);
      expect(await pending).toEqual({ action: 'new', reason: 'stage2_classifier_error' });
    } finally {
      vi.useRealTimers();
    }
  });
});
