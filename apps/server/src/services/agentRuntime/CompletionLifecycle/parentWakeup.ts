import { RequestTrigger } from '@lobechat/types';
import debug from 'debug';

import { AgentModel } from '@/database/models/agent';
import { MessageModel } from '@/database/models/message';
import { TopicModel } from '@/database/models/topic';
import { queueFollowUp } from '@/server/services/aiAgent/steerQueue/followUps';

import type { CompletionLifecycleDeps } from './types';

const log = debug('lobe-server:completion-lifecycle:parent-wakeup');

const PREVIEW_CHAR_LIMIT = 1500;

const escapeAttr = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');

export interface ChildTopicCompletionMessageParams {
  agentId?: string;
  agentTitle?: string;
  deliverable?: string;
  errorMessage?: string;
  status: string;
  topicId: string;
  topicTitle?: string | null;
}

export const buildChildTopicCompletionMessage = ({
  agentId,
  agentTitle,
  deliverable,
  errorMessage,
  status,
  topicId,
  topicTitle,
}: ChildTopicCompletionMessageParams): string => {
  const attrs = [
    ['topic_id', topicId],
    ['agent_id', agentId],
    ['agent', agentTitle],
    ['status', status],
  ]
    .filter((entry): entry is [string, string] => !!entry[1])
    .map(([k, v]) => `${k}="${escapeAttr(v)}"`)
    .join(' ');

  const label = topicTitle?.trim() || topicId;
  const header = `Child topic "${label}" (${topicId}) finished with status: ${status}.`;
  const lines = [`<child_topic_completed ${attrs}>`, header];

  if (errorMessage?.trim()) {
    lines.push(`Error: ${errorMessage.trim()}`);
  }

  const trimmed = deliverable?.trim();
  if (trimmed) {
    const truncated = trimmed.length > PREVIEW_CHAR_LIMIT;
    const preview = truncated ? `${trimmed.slice(0, PREVIEW_CHAR_LIMIT)}…` : trimmed;
    lines.push('', preview);
    if (truncated) {
      lines.push('', `(Truncated; run \`lh topic view ${topicId}\` for the full output.)`);
    }
  } else {
    lines.push(`Run \`lh topic view ${topicId}\` to inspect the full transcript.`);
  }

  lines.push('</child_topic_completed>');
  return lines.join('\n');
};

export interface NotifyParentTopicParams {
  childAgentId?: string;
  deliverable?: string;
  errorMessage?: string;
  operationId: string;
  reason: string;
  startedAt?: Date | string;
  topicId: string;
  userId: string;
}

/**
 * Reactively wakes the parent conversation (`topic.metadata.openedBy`) when a
 * child topic launched via `lh topic send --new` reaches a terminal state.
 * Skips when the child already replied explicitly via `lh message reply`.
 */
export const notifyParentTopicOnCompletion = async (
  deps: CompletionLifecycleDeps,
  params: NotifyParentTopicParams,
): Promise<void> => {
  const { childAgentId, deliverable, errorMessage, operationId, reason, startedAt, topicId, userId } =
    params;

  try {
    const topicModel = new TopicModel(deps.serverDB, userId, deps.workspaceId);
    const childTopic = await topicModel.findById(topicId);
    const openedBy = childTopic?.metadata?.openedBy;
    if (!openedBy?.topicId || openedBy.topicId === topicId) return;

    const parentTopic = await topicModel.findById(openedBy.topicId);
    if (!parentTopic) return;

    const parentAgentId = openedBy.agentId || parentTopic.agentId;
    if (!parentAgentId) return;

    // Skip if the child already explicitly replied to the parent topic during this run.
    const startedMs = startedAt ? new Date(startedAt).getTime() : 0;
    const messageModel = new MessageModel(deps.serverDB, userId, deps.workspaceId);
    const recentParentMessages = await messageModel.query({
      pageSize: 20,
      topicId: openedBy.topicId,
    });
    const alreadyReplied = recentParentMessages.some((msg: any) => {
      const senderTopicId = msg?.metadata?.agentSender?.topicId;
      if (senderTopicId !== topicId) return false;
      if (!startedMs) return true;
      const createdMs = msg?.createdAt ? new Date(msg.createdAt).getTime() : 0;
      return createdMs >= startedMs;
    });
    if (alreadyReplied) {
      log('[%s] Child topic %s already replied to parent %s; skipping auto-wakeup', operationId, topicId, openedBy.topicId);
      return;
    }

    const effectiveChildAgentId = childAgentId || childTopic.agentId || undefined;
    let childAgentTitle: string | undefined;
    if (effectiveChildAgentId) {
      const display = await new AgentModel(deps.serverDB, userId, deps.workspaceId)
        .getAgentDisplayFields(effectiveChildAgentId)
        .catch(() => undefined);
      childAgentTitle = display?.name || display?.title || undefined;
    }

    const prompt = buildChildTopicCompletionMessage({
      agentId: effectiveChildAgentId,
      agentTitle: childAgentTitle,
      deliverable,
      errorMessage,
      status: reason,
      topicId,
      topicTitle: childTopic.title,
    });

    const wakeupRequest = {
      agentId: parentAgentId,
      appContext: { topicId: openedBy.topicId },
      prompt,
      trigger: RequestTrigger.Notify,
    };

    const queued = await queueFollowUp(
      { db: deps.serverDB, userId, workspaceId: deps.workspaceId },
      {
        id: `child-done:${operationId}`,
        request: wakeupRequest,
        scope: { topicId: openedBy.topicId },
        sourceOperationId: operationId,
      },
    );
    if (queued.queued) {
      log('[%s] Queued child completion wakeup for busy parent topic %s', operationId, openedBy.topicId);
      return;
    }
    if (queued.reason !== 'idle') {
      log('[%s] Parent topic %s queue refused (%s); skipping wakeup', operationId, openedBy.topicId, queued.reason);
      return;
    }

    const { AiAgentService } = await import('@/server/services/aiAgent');
    await new AiAgentService(deps.serverDB, userId, { workspaceId: deps.workspaceId }).execAgent({
      ...wakeupRequest,
      sourceOperationId: operationId,
    });
    log('[%s] Woke idle parent topic %s for child %s (%s)', operationId, openedBy.topicId, topicId, reason);
  } catch (error) {
    log('[%s] Parent topic wakeup failed (non-fatal): %O', operationId, error);
  }
};
