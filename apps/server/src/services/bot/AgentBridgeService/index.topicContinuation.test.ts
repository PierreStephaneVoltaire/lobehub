import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createClient,
  createMessage,
  createThread,
  FAKE_DB,
  THREAD_ID,
  USER_ID,
} from './testUtils';

const mockGetUserSettings = vi.hoisted(() => vi.fn());
const mockExecAgent = vi.hoisted(() => vi.fn());
const mockFormatPrompt = vi.hoisted(() => vi.fn());
const mockGetPlatform = vi.hoisted(() => vi.fn());
const mockIsQueueAgentRuntimeEnabled = vi.hoisted(() => vi.fn());
const mockTopicFindById = vi.hoisted(() => vi.fn());
const mockIsRunningOperationAlive = vi.hoisted(() => vi.fn());
const mockResolveTopicContinuation = vi.hoisted(() => vi.fn());

vi.mock('./topicContinuation', () => ({
  resolveTopicContinuation: mockResolveTopicContinuation,
}));

vi.mock('@/database/models/topic', () => ({
  TopicModel: vi.fn().mockImplementation(function () {
    return {
      findById: mockTopicFindById,
      isRunningOperationAlive: mockIsRunningOperationAlive,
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

vi.mock('@/envs/app', () => ({
  appEnv: {
    APP_URL: '',
    INTERNAL_APP_URL: '',
  },
}));

vi.mock('@/server/services/aiAgent', () => ({
  AiAgentService: vi.fn().mockImplementation(function () {
    return {
      execAgent: mockExecAgent,
    };
  }),
}));

vi.mock('@/server/services/gateway/MessageGatewayClient', () => ({
  getMessageGatewayClient: vi.fn().mockReturnValue({ isConfigured: false, isEnabled: false }),
}));

vi.mock('@/server/services/queue/impls', () => ({
  isQueueAgentRuntimeEnabled: mockIsQueueAgentRuntimeEnabled,
}));

vi.mock('@/server/services/bot/formatPrompt', () => ({
  buildBotSender: vi.fn((message: any, platform: string) => ({
    fullName: message?.author?.fullName,
    id: message?.author?.userId,
    platform,
  })),
  formatPrompt: mockFormatPrompt,
}));

vi.mock('@/server/services/bot/platforms', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    platformRegistry: {
      getPlatform: mockGetPlatform,
    },
  };
});

const { AgentBridgeService } = await import('./index');

const makeMessage = (text: string) => ({ ...createMessage(), text });

describe('AgentBridgeService topic continuation wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecAgent.mockResolvedValue({
      assistantMessageId: 'assistant-msg-1',
      createdAt: new Date().toISOString(),
      operationId: 'op-1',
      topicId: 'topic-continued',
    });
    mockFormatPrompt.mockReturnValue('2 use task');
    mockGetPlatform.mockReturnValue({ id: 'discord', supportsMessageEdit: true });
    mockGetUserSettings.mockResolvedValue({ general: { timezone: 'UTC' } });
    mockIsQueueAgentRuntimeEnabled.mockReturnValue(true);
    mockIsRunningOperationAlive.mockResolvedValue(false);
    mockResolveTopicContinuation.mockResolvedValue({ action: 'new', reason: 'no_candidates' });
  });

  it('continues a stale topic in handleSubscribedMessage when resolveTopicContinuation matches', async () => {
    const staleTopic = {
      agentId: 'agent-1',
      id: 'topic-stale',
      updatedAt: new Date(Date.now() - 5 * 60 * 60 * 1000),
    };
    mockTopicFindById.mockResolvedValue(staleTopic);
    mockResolveTopicContinuation.mockResolvedValue({
      action: 'continue',
      confidence: 0.85,
      reason: 'Follow-up option selection',
      stage: 'context',
      topicId: 'topic-stale',
    });

    const service = new AgentBridgeService(FAKE_DB, USER_ID);
    const thread = createThread({ topicId: 'topic-stale' });

    await service.handleSubscribedMessage(thread, makeMessage('2 use task'), {
      agentId: 'agent-1',
      botContext: { platformThreadId: THREAD_ID } as any,
      client: createClient(),
    });

    expect(mockResolveTopicContinuation).toHaveBeenCalledTimes(1);
    expect(thread.setState).not.toHaveBeenCalledWith(
      expect.objectContaining({ topicId: undefined }),
    );
    expect(mockExecAgent).toHaveBeenCalledTimes(1);
    expect(mockExecAgent.mock.calls[0][0].appContext?.topicId).toBe('topic-stale');
  });

  it('persists resolved topicId and refreshes topic row when continuation picks a different topic', async () => {
    const staleTopic = {
      agentId: 'agent-1',
      id: 'topic-old',
      updatedAt: new Date(Date.now() - 5 * 60 * 60 * 1000),
    };
    const otherTopic = {
      agentId: 'agent-1',
      id: 'topic-match',
      updatedAt: new Date(Date.now() - 60 * 60 * 1000),
    };
    mockTopicFindById.mockImplementation(async (id: string) =>
      id === 'topic-match' ? otherTopic : staleTopic,
    );
    mockResolveTopicContinuation.mockResolvedValue({
      action: 'continue',
      confidence: 0.9,
      reason: 'Matches topic-match',
      stage: 'context',
      topicId: 'topic-match',
    });

    const service = new AgentBridgeService(FAKE_DB, USER_ID);
    const thread = createThread({ topicId: 'topic-old' });

    await service.handleSubscribedMessage(thread, makeMessage('2 use task'), {
      agentId: 'agent-1',
      botContext: { platformThreadId: THREAD_ID } as any,
      client: createClient(),
    });

    expect(thread.setState).toHaveBeenCalledWith(
      expect.objectContaining({ topicId: 'topic-match' }),
    );
    expect(mockTopicFindById).toHaveBeenCalledWith('topic-match');
    expect(mockExecAgent.mock.calls[0][0].appContext?.topicId).toBe('topic-match');
  });

  it('continues a matching topic in handleMention and persists topicId when subscribed', async () => {
    mockResolveTopicContinuation.mockResolvedValue({
      action: 'continue',
      confidence: 0.87,
      reason: 'Matches recent topic',
      stage: 'title',
      topicId: 'topic-continued',
    });

    const service = new AgentBridgeService(FAKE_DB, USER_ID);
    const thread = createThread();
    const client = createClient();

    await service.handleMention(thread, makeMessage('2 use task'), {
      agentId: 'agent-1',
      botContext: { platformThreadId: THREAD_ID } as any,
      client,
    });

    expect(mockResolveTopicContinuation).toHaveBeenCalledTimes(1);
    expect(mockExecAgent.mock.calls[0][0].appContext?.topicId).toBe('topic-continued');
    expect(thread.setState).toHaveBeenCalledWith(
      expect.objectContaining({ topicId: 'topic-continued' }),
    );
  });

  it('bypasses continuation lookup in handleMention when forceNewTopic is true (/new flow)', async () => {
    const service = new AgentBridgeService(FAKE_DB, USER_ID);
    const thread = createThread();
    const client = createClient();

    await service.handleMention(thread, makeMessage('fresh start'), {
      agentId: 'agent-1',
      botContext: { platformThreadId: THREAD_ID } as any,
      client,
      forceNewTopic: true,
    });

    expect(mockResolveTopicContinuation).not.toHaveBeenCalled();
    expect(mockExecAgent.mock.calls[0][0].appContext?.topicId).toBeUndefined();
  });
});
