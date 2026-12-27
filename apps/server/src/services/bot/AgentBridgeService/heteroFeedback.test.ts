import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createClient, createMessage, createThread, THREAD_ID, USER_ID } from './testUtils';

const mocks = vi.hoisted(() => ({
  execAgent: vi.fn(),
  getPlatform: vi.fn(),
  getUserSettings: vi.fn(),
  isQueueAgentRuntimeEnabled: vi.fn(),
  topicFindById: vi.fn(),
}));

vi.mock('@/database/models/topic', () => ({
  TopicModel: vi.fn().mockImplementation(function () {
    return {
      findById: mocks.topicFindById,
      isRunningOperationAlive: vi.fn().mockResolvedValue(false),
    };
  }),
}));

vi.mock('@/database/models/user', () => ({
  UserModel: vi.fn().mockImplementation(function () {
    return {
      getUserSettings: mocks.getUserSettings,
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
      execAgent: mocks.execAgent,
    };
  }),
}));

vi.mock('@/server/services/gateway/MessageGatewayClient', () => ({
  getMessageGatewayClient: vi.fn().mockReturnValue({ isConfigured: false, isEnabled: false }),
}));

vi.mock('@/server/services/queue/impls', () => ({
  isQueueAgentRuntimeEnabled: mocks.isQueueAgentRuntimeEnabled,
}));

vi.mock('@/server/services/systemAgent', () => ({
  SystemAgentService: vi.fn(),
}));

vi.mock('../platforms', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    platformRegistry: {
      getPlatform: mocks.getPlatform,
    },
  };
});

vi.mock('../reactionState', () => ({
  clearReactionState: vi.fn().mockResolvedValue(undefined),
  saveReactionState: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./topicContinuation', () => ({
  resolveTopicContinuation: vi.fn().mockResolvedValue({ decision: 'new' }),
}));

const { AgentBridgeService } = await import('./index');

const dbWithAgent = (agencyConfig: unknown) =>
  ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ agencyConfig }],
        }),
      }),
    }),
  }) as any;

describe('AgentBridgeService hetero followup feedback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUserSettings.mockResolvedValue({});
    mocks.isQueueAgentRuntimeEnabled.mockReturnValue(false);
    mocks.getPlatform.mockReturnValue({
      name: 'Discord',
      supportsMarkdown: true,
      supportsMessageEdit: true,
    });
    mocks.execAgent.mockImplementation(async ({ hooks }) => {
      const onComplete = hooks.find((h: any) => h.type === 'onComplete');
      queueMicrotask(() => {
        onComplete?.handler({ lastAssistantContent: 'All done', reason: 'done' });
      });
      return { operationId: 'op_1', topicId: 'tpc_1' };
    });
  });

  it('shows reactions, typing, and processing message immediately on followup wakes for hetero agents', async () => {
    const bridge = new AgentBridgeService(
      dbWithAgent({ heterogeneousProvider: { type: 'antigravity' } }),
      USER_ID,
    );
    const thread = createThread();
    const message = createMessage();
    const replaceReaction = vi.fn().mockResolvedValue(undefined);
    const client = createClient();
    client.getMessenger.mockReturnValue({ replaceReaction, triggerTyping: vi.fn() });

    await bridge.handleMention(thread, message, {
      agentId: 'agt_if',
      botContext: {
        applicationId: 'app_1',
        isOwner: true,
        platform: 'discord',
        platformThreadId: THREAD_ID,
      },
      botSettings: { processingMessage: true },
      client,
      reactionMode: 'minimal',
      wakeKind: 'followup',
    });

    expect(replaceReaction).toHaveBeenCalled();
    expect(thread.startTyping).toHaveBeenCalled();
    expect(thread.post).toHaveBeenCalledTimes(1);
  });

  it('keeps feedback deferred on followup wakes for native non-hetero agents', async () => {
    const bridge = new AgentBridgeService(dbWithAgent(null), USER_ID);
    const thread = createThread();
    const message = createMessage();
    const replaceReaction = vi.fn().mockResolvedValue(undefined);
    const client = createClient();
    client.getMessenger.mockReturnValue({ replaceReaction, triggerTyping: vi.fn() });

    await bridge.handleMention(thread, message, {
      agentId: 'agt_native',
      botContext: {
        applicationId: 'app_1',
        isOwner: true,
        platform: 'discord',
        platformThreadId: THREAD_ID,
      },
      botSettings: { processingMessage: true },
      client,
      reactionMode: 'minimal',
      wakeKind: 'followup',
    });

    expect(replaceReaction).not.toHaveBeenCalled();
    expect(thread.startTyping).not.toHaveBeenCalled();
    expect(thread.post).toHaveBeenCalledWith({ markdown: 'All done' });
  });
});
