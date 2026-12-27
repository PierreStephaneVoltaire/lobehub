import type { ChatTopicBotContext } from '@lobechat/types';
import debug from 'debug';

import { AgentBotProviderModel } from '@/database/models/agentBotProvider';
import { TopicModel } from '@/database/models/topic';
import { KeyVaultsGateKeeper } from '@/server/modules/KeyVaultsEncrypt';
import {
  createMessageServiceForCredentials,
  resolveMessengerKeyTarget,
} from '@/server/services/bot/messageTarget';
import { mergeWithDefaults, platformRegistry } from '@/server/services/bot/platforms';
import { renderFinalReply, splitMessage } from '@/server/services/bot/replyTemplate';

import type { CompletionLifecycleDeps } from './types';

const log = debug('lobe-server:completion-lifecycle:bot-relay');

const DEFAULT_CHAR_LIMIT = 2000;

export const extractChannelIdFromPlatformThreadId = (
  platform: string,
  platformThreadId: string,
): string | undefined => {
  const parts = platformThreadId.split(':');
  switch (platform) {
    case 'discord': {
      return parts[3] || parts[2] || undefined;
    }
    case 'slack':
    case 'telegram':
    case 'feishu':
    case 'lark':
    case 'qq':
    case 'dingtalk':
    case 'wecom':
    case 'wechat': {
      return parts.at(-1) || undefined;
    }
    default: {
      return parts.at(-1) || undefined;
    }
  }
};

export interface RelayNotifyCompletionParams {
  content: string;
  operationId: string;
  topicId: string;
  userId: string;
}

export const relayNotifyCompletionToBotChannel = async (
  deps: CompletionLifecycleDeps,
  params: RelayNotifyCompletionParams,
): Promise<boolean> => {
  const { content, operationId, topicId, userId } = params;
  const trimmed = content.trim();
  if (!trimmed) return false;

  try {
    const topic = await new TopicModel(deps.serverDB, userId, deps.workspaceId).findById(topicId);
    const botContext = topic?.metadata?.bot as ChatTopicBotContext | undefined;
    if (!botContext?.platform || !botContext.platformThreadId) return false;
    if (botContext.platform === 'webhook') return false;

    const channelId = extractChannelIdFromPlatformThreadId(
      botContext.platform,
      botContext.platformThreadId,
    );
    if (!channelId) return false;

    let service:
      | Awaited<ReturnType<typeof resolveMessengerKeyTarget>>
      | {
          platform: string;
          service: ReturnType<typeof createMessageServiceForCredentials>;
          settings: Record<string, unknown>;
        }
      | undefined;

    if (botContext.messengerInstallationKey) {
      service = await resolveMessengerKeyTarget(
        botContext.platform,
        botContext.messengerInstallationKey,
      );
    } else if (botContext.applicationId) {
      const gateKeeper = await KeyVaultsGateKeeper.initWithEnvKey();
      const providerModel = new AgentBotProviderModel(
        deps.serverDB,
        userId,
        gateKeeper,
        deps.workspaceId,
      );
      const provider = await providerModel.findEnabledByApplicationId(
        botContext.platform,
        botContext.applicationId,
      );
      if (!provider?.credentials) return false;
      const definition = platformRegistry.getPlatform(provider.platform);
      const settings = definition
        ? mergeWithDefaults(
            definition.schema,
            provider.settings as Record<string, unknown> | undefined,
          )
        : ((provider.settings as Record<string, unknown>) ?? {});
      service = {
        platform: provider.platform,
        service: createMessageServiceForCredentials(
          provider.platform,
          provider.applicationId,
          provider.credentials as Record<string, any>,
          { userId },
        ),
        settings,
      };
    }

    if (!service) return false;

    const rawLimit = service.settings?.charLimit;
    const charLimit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0
        ? rawLimit
        : DEFAULT_CHAR_LIMIT;
    const rendered = renderFinalReply(trimmed);
    const chunks = splitMessage(rendered, charLimit);

    for (const chunk of chunks) {
      await service.service.sendMessage({
        channelId,
        content: chunk,
        platform: service.platform as any,
      });
    }

    log(
      '[%s] Relayed notify completion for topic %s to %s channel %s (%d chunk(s))',
      operationId,
      topicId,
      botContext.platform,
      channelId,
      chunks.length,
    );
    return true;
  } catch (error) {
    log(
      '[%s] Failed to relay notify completion for topic %s (non-fatal): %O',
      operationId,
      topicId,
      error,
    );
    return false;
  }
};
