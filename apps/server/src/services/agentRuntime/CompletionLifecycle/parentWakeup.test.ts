import { RequestTrigger } from '@lobechat/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  execAgent: vi.fn(),
  findTopicById: vi.fn(),
  getAgentDisplayFields: vi.fn(),
  queryMessages: vi.fn(),
  queueFollowUp: vi.fn(),
}));

vi.mock('@/database/models/topic', () => ({
  TopicModel: class {
    findById = mocks.findTopicById;
  },
}));

vi.mock('@/database/models/message', () => ({
  MessageModel: class {
    query = mocks.queryMessages;
  },
}));

vi.mock('@/database/models/agent', () => ({
  AgentModel: class {
    getAgentDisplayFields = mocks.getAgentDisplayFields;
  },
}));

vi.mock('@/server/services/aiAgent/steerQueue/followUps', () => ({
  queueFollowUp: mocks.queueFollowUp,
}));

vi.mock('@/server/services/aiAgent', () => ({
  AiAgentService: class {
    execAgent = mocks.execAgent;
  },
}));

import { buildChildTopicCompletionMessage, notifyParentTopicOnCompletion } from './parentWakeup';

describe('buildChildTopicCompletionMessage', () => {
  it('formats a structured completion message with preview', () => {
    const msg = buildChildTopicCompletionMessage({
      agentId: 'agt_plan',
      agentTitle: 'plan-agy',
      deliverable: 'Here is the implementation plan.',
      status: 'done',
      topicId: 'tpc_child',
      topicTitle: 'Plan: issue #169',
    });

    expect(msg).toContain(
      '<child_topic_completed topic_id="tpc_child" agent_id="agt_plan" agent="plan-agy" status="done">',
    );
    expect(msg).toContain('Child topic "Plan: issue #169" (tpc_child) finished with status: done.');
    expect(msg).toContain('Here is the implementation plan.');
    expect(msg).toContain('</child_topic_completed>');
  });

  it('truncates long deliverables and includes lh topic view hint', () => {
    const msg = buildChildTopicCompletionMessage({
      deliverable: 'x'.repeat(2000),
      status: 'done',
      topicId: 'tpc_big',
    });

    expect(msg).toContain('lh topic view tpc_big');
    expect(msg.length).toBeLessThan(2000);
  });

  it('includes error details on failure', () => {
    const msg = buildChildTopicCompletionMessage({
      errorMessage: 'Quota exceeded',
      status: 'error',
      topicId: 'tpc_err',
    });

    expect(msg).toContain('status="error"');
    expect(msg).toContain('Error: Quota exceeded');
    expect(msg).toContain('lh topic view tpc_err');
  });
});

describe('notifyParentTopicOnCompletion', () => {
  const deps = { serverDB: {} as any, userId: 'user-1', workspaceId: undefined } as any;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.queryMessages.mockResolvedValue([]);
    mocks.getAgentDisplayFields.mockResolvedValue({ name: 'plan-agy', title: 'plan-agy' });
    mocks.queueFollowUp.mockResolvedValue({ queued: false, reason: 'idle' });
    mocks.execAgent.mockResolvedValue({ operationId: 'op_parent_wake' });
  });

  it('does nothing when the child topic has no openedBy metadata', async () => {
    mocks.findTopicById.mockResolvedValue({ id: 'tpc_child', metadata: {} });

    await notifyParentTopicOnCompletion(deps, {
      deliverable: 'Done.',
      operationId: 'op_child',
      reason: 'done',
      topicId: 'tpc_child',
      userId: 'user-1',
    });

    expect(mocks.queueFollowUp).not.toHaveBeenCalled();
    expect(mocks.execAgent).not.toHaveBeenCalled();
  });

  it('wakes an idle parent topic via AiAgentService.execAgent', async () => {
    mocks.findTopicById
      .mockResolvedValueOnce({
        agentId: 'agt_plan',
        id: 'tpc_child',
        metadata: { openedBy: { agentId: 'agt_if', topicId: 'tpc_parent' } },
        title: 'Plan #169',
      })
      .mockResolvedValueOnce({
        agentId: 'agt_if',
        id: 'tpc_parent',
      });

    await notifyParentTopicOnCompletion(deps, {
      childAgentId: 'agt_plan',
      deliverable: 'Plan complete.',
      operationId: 'op_child',
      reason: 'done',
      startedAt: '2026-12-24T09:00:00Z',
      topicId: 'tpc_child',
      userId: 'user-1',
    });

    expect(mocks.queueFollowUp).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1' }),
      expect.objectContaining({
        id: 'child-done:op_child',
        scope: { topicId: 'tpc_parent' },
        sourceOperationId: 'op_child',
      }),
    );
    expect(mocks.execAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'agt_if',
        appContext: { topicId: 'tpc_parent' },
        prompt: expect.stringContaining('<child_topic_completed topic_id="tpc_child"'),
        sourceOperationId: 'op_child',
        trigger: RequestTrigger.Notify,
      }),
    );
  });

  it('queues behind a busy parent topic instead of starting a concurrent run', async () => {
    mocks.findTopicById
      .mockResolvedValueOnce({
        agentId: 'agt_plan',
        id: 'tpc_child',
        metadata: { openedBy: { agentId: 'agt_if', topicId: 'tpc_parent' } },
        title: 'Plan #169',
      })
      .mockResolvedValueOnce({
        agentId: 'agt_if',
        id: 'tpc_parent',
      });
    mocks.queueFollowUp.mockResolvedValue({ id: 'child-done:op_child', length: 1, queued: true, state: 'queued' });

    await notifyParentTopicOnCompletion(deps, {
      childAgentId: 'agt_plan',
      deliverable: 'Plan complete.',
      operationId: 'op_child',
      reason: 'done',
      topicId: 'tpc_child',
      userId: 'user-1',
    });

    expect(mocks.queueFollowUp).toHaveBeenCalledTimes(1);
    expect(mocks.execAgent).not.toHaveBeenCalled();
  });

  it('skips wakeup when the child already replied explicitly during this run', async () => {
    mocks.findTopicById
      .mockResolvedValueOnce({
        agentId: 'agt_plan',
        id: 'tpc_child',
        metadata: { openedBy: { agentId: 'agt_if', topicId: 'tpc_parent' } },
      })
      .mockResolvedValueOnce({
        agentId: 'agt_if',
        id: 'tpc_parent',
      });
    mocks.queryMessages.mockResolvedValue([
      {
        createdAt: '2026-12-24T09:05:00Z',
        metadata: { agentSender: { topicId: 'tpc_child' } },
      },
    ]);

    await notifyParentTopicOnCompletion(deps, {
      childAgentId: 'agt_plan',
      deliverable: 'Plan complete.',
      operationId: 'op_child',
      reason: 'done',
      startedAt: '2026-12-24T09:00:00Z',
      topicId: 'tpc_child',
      userId: 'user-1',
    });

    expect(mocks.queueFollowUp).not.toHaveBeenCalled();
    expect(mocks.execAgent).not.toHaveBeenCalled();
  });
});
