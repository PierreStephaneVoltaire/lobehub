import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  extractChannelIdFromPlatformThreadId,
  relayNotifyCompletionToBotChannel,
} from './botRelay';

const mocks = vi.hoisted(() => ({
  createMessageServiceForCredentials: vi.fn(),
  findEnabledByApplicationId: vi.fn(),
  findTopicById: vi.fn(),
  getPlatform: vi.fn(),
  resolveMessengerKeyTarget: vi.fn(),
  sendMessage: vi.fn(),
}));

vi.mock('@/database/models/topic', () => ({
  TopicModel: class {
    findById = mocks.findTopicById;
  },
}));

vi.mock('@/database/models/agentBotProvider', () => ({
  AgentBotProviderModel: class {
    findEnabledByApplicationId = mocks.findEnabledByApplicationId;
  },
}));

vi.mock('@/server/modules/KeyVaultsEncrypt', () => ({
  KeyVaultsGateKeeper: {
    initWithEnvKey: async () => ({}),
  },
}));

vi.mock('@/server/services/bot/messageTarget', () => ({
  createMessageServiceForCredentials: mocks.createMessageServiceForCredentials,
  resolveMessengerKeyTarget: mocks.resolveMessengerKeyTarget,
}));

vi.mock('@/server/services/bot/platforms', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    platformRegistry: {
      getPlatform: mocks.getPlatform,
    },
  };
});

describe('extractChannelIdFromPlatformThreadId', () => {
  it('extracts channel and thread ids for Discord', () => {
    expect(extractChannelIdFromPlatformThreadId('discord', 'discord:100:200')).toBe('200');
    expect(extractChannelIdFromPlatformThreadId('discord', 'discord:100:200:300')).toBe('300');
  });

  it('extracts chat id for other platforms', () => {
    expect(extractChannelIdFromPlatformThreadId('telegram', 'telegram:987654')).toBe('987654');
  });
});

describe('relayNotifyCompletionToBotChannel', () => {
  const deps = { serverDB: {} as any, userId: 'u_1', workspaceId: undefined } as any;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPlatform.mockReturnValue(undefined);
    mocks.sendMessage.mockResolvedValue({ messageId: 'm_1' });
    mocks.createMessageServiceForCredentials.mockReturnValue({
      sendMessage: mocks.sendMessage,
    });
  });

  it('returns false for non-bot topics', async () => {
    mocks.findTopicById.mockResolvedValue({ id: 'tpc_1', metadata: {} });

    const sent = await relayNotifyCompletionToBotChannel(deps, {
      content: 'PR #10 opened',
      operationId: 'op_1',
      topicId: 'tpc_1',
      userId: 'u_1',
    });

    expect(sent).toBe(false);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('relays notify completion reply to bound Discord channel', async () => {
    mocks.findTopicById.mockResolvedValue({
      id: 'tpc_1',
      metadata: {
        bot: {
          applicationId: '1459678985473757400',
          isOwner: true,
          platform: 'discord',
          platformThreadId: 'discord:1007381699346301038:1584363521250955346',
        },
      },
    });
    mocks.findEnabledByApplicationId.mockResolvedValue({
      applicationId: '1459678985473757400',
      credentials: { botToken: 'tok' },
      enabled: true,
      platform: 'discord',
      settings: { charLimit: 1900 },
    });

    const sent = await relayNotifyCompletionToBotChannel(deps, {
      content: 'PR #10 opened: https://github.com/PierreStephaneVoltaire/lobehub/pull/10',
      operationId: 'op_1',
      topicId: 'tpc_1',
      userId: 'u_1',
    });

    expect(sent).toBe(true);
    expect(mocks.sendMessage).toHaveBeenCalledWith({
      channelId: '1584363521250955346',
      content: 'PR #10 opened: https://github.com/PierreStephaneVoltaire/lobehub/pull/10',
      platform: 'discord',
    });
  });

  it('splits long replies by charLimit into multiple messages', async () => {
    mocks.findTopicById.mockResolvedValue({
      id: 'tpc_1',
      metadata: {
        bot: {
          applicationId: '1459678985473757400',
          platform: 'discord',
          platformThreadId: 'discord:100:200:300',
        },
      },
    });
    mocks.findEnabledByApplicationId.mockResolvedValue({
      applicationId: '1459678985473757400',
      credentials: { botToken: 'tok' },
      enabled: true,
      platform: 'discord',
      settings: { charLimit: 20 },
    });

    const sent = await relayNotifyCompletionToBotChannel(deps, {
      content: 'First paragraph here.\n\nSecond paragraph here.',
      operationId: 'op_1',
      topicId: 'tpc_1',
      userId: 'u_1',
    });

    expect(sent).toBe(true);
    expect(mocks.sendMessage.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: '300', platform: 'discord' }),
    );
  });

  it('skips webhook bot topics and returns false when provider is disabled/missing', async () => {
    mocks.findTopicById.mockResolvedValueOnce({
      id: 'tpc_wh',
      metadata: {
        bot: {
          applicationId: 'If-coach',
          platform: 'webhook',
          platformThreadId: 'webhook:bot=If-coach:direct:conv1',
        },
      },
    });
    expect(
      await relayNotifyCompletionToBotChannel(deps, {
        content: 'OK',
        operationId: 'op_wh',
        topicId: 'tpc_wh',
        userId: 'u_1',
      }),
    ).toBe(false);

    mocks.findTopicById.mockResolvedValueOnce({
      id: 'tpc_2',
      metadata: {
        bot: {
          applicationId: 'app_missing',
          platform: 'discord',
          platformThreadId: 'discord:100:200',
        },
      },
    });
    mocks.findEnabledByApplicationId.mockResolvedValueOnce(null);
    expect(
      await relayNotifyCompletionToBotChannel(deps, {
        content: 'Done',
        operationId: 'op_2',
        topicId: 'tpc_2',
        userId: 'u_1',
      }),
    ).toBe(false);
  });
});
