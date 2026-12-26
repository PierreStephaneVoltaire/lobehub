import { TRACING_SCENARIOS } from '@lobechat/const';
import type { TracingOptions } from '@lobechat/llm-generation-tracing';
import {
  BOT_TOPIC_CONTINUATION_DECISIONS,
  BOT_TOPIC_CONTINUATION_JSON_SCHEMA,
  BOT_TOPIC_CONTINUATION_PROMPT_VERSION,
  type BotTopicContinuationCandidate,
  type BotTopicContinuationContextMessage,
  type BotTopicContinuationInput,
  chainBotTopicContinuation,
} from '@lobechat/prompts';
import { RequestTrigger } from '@lobechat/types';
import type { Message, Thread } from 'chat';
import debug from 'debug';
import { z } from 'zod';

import { MessageModel } from '@/database/models/message';
import { TopicModel } from '@/database/models/topic';
import { UserModel } from '@/database/models/user';
import type { TopicItem } from '@/database/schemas';
import type { LobeChatDatabase } from '@/database/type';
import { AiGenerationService } from '@/server/services/aiGeneration';
import { formatPrompt } from '@/server/services/bot/formatPrompt';
import { resolveSystemAgentModelConfig } from '@/server/services/systemAgent/modelConfig';

import type { PlatformClient } from '../platforms';
import type { ThreadState } from './types';

const log = debug('lobe-server:bot:topic-continuation');

export const CANDIDATE_TOPIC_LIMIT = 5;
export const MIN_FALLBACK_CONTEXT_MESSAGES = 5;
export const FALLBACK_CONTEXT_MESSAGE_LIMIT = 10;
export const TITLE_MATCH_CONFIDENCE_THRESHOLD = 0.75;
export const CONTEXT_MATCH_CONFIDENCE_THRESHOLD = 0.6;
export const CLASSIFIER_TIMEOUT_MS = 4000;

const MAX_INCOMING_CHARS = 1000;
const MAX_TITLE_CHARS = 120;
const MAX_DESCRIPTION_CHARS = 240;
const MAX_HISTORY_LINE_CHARS = 400;
const CHANNEL_CONTEXT_FETCH_LIMIT = 6;

const TopicContinuationSchema = z.object({
  confidence: z.number().min(0).max(1),
  decision: z.enum(BOT_TOPIC_CONTINUATION_DECISIONS),
  reason: z.string(),
  topicId: z.string().nullable(),
});

export type TopicContinuationDecision = z.infer<typeof TopicContinuationSchema>;

export interface ResolveTopicContinuationParams {
  agentId: string;
  cachedTopic?: TopicItem;
  client?: PlatformClient;
  db: LobeChatDatabase;
  message: Message;
  platformThreadId?: string;
  thread?: Thread<ThreadState>;
  userId: string;
  workspaceId?: string;
}

export type ResolveTopicContinuationResult =
  | {
      action: 'continue';
      confidence: number;
      reason: string;
      stage: 'context' | 'title';
      topicId: string;
    }
  | {
      action: 'new';
      reason: string;
    };

const truncate = (text: string, maxChars: number): string =>
  text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;

const stripSpeakerTag = (text: string): string =>
  text.replace(/^\s*<speaker\b[^>]*\/>\s*/i, '').trim();

const normalizeWhitespace = (text: string): string => text.replaceAll(/\s+/g, ' ').trim();

const extractAttachmentHints = (message: Message): string => {
  const attachments = (message as { attachments?: Array<{ name?: string; url?: string }> })
    .attachments;
  if (!Array.isArray(attachments) || attachments.length === 0) return '';

  const names = attachments
    .map((attachment) => attachment?.name?.trim())
    .filter((name): name is string => Boolean(name));
  if (names.length === 0) return '';

  return `[attachments: ${names.join(', ')}]`;
};

/**
 * Normalize an inbound bot message for classification: format with the same
 * helper used by the agent bridge, strip leading `<speaker ... />` tags, keep
 * any `<referenced_message>` block, fall back to attachment filenames when text
 * is empty, and cap length.
 */
export const normalizeIncomingText = (message: Message, client?: PlatformClient): string => {
  const formatted = formatPrompt(message as any, {
    resolveMentions: client?.resolveMentions
      ? (text: string, msg?: unknown) => client.resolveMentions!(text, msg)
      : undefined,
    sanitizeUserInput: client?.sanitizeUserInput
      ? (text: string, msg?: unknown) => client.sanitizeUserInput!(text, msg)
      : undefined,
  });

  const stripped = stripSpeakerTag(formatted);
  const rawText = stripped || message.text?.trim() || extractAttachmentHints(message);
  return truncate(rawText.trim(), MAX_INCOMING_CHARS);
};

const toCandidate = (topic: TopicItem): BotTopicContinuationCandidate => {
  const title = topic.title?.trim();
  const description = topic.description?.trim();
  const updatedAt = topic.updatedAt ? new Date(topic.updatedAt).toISOString() : undefined;

  return {
    ...(description && {
      description: truncate(normalizeWhitespace(description), MAX_DESCRIPTION_CHARS),
    }),
    id: topic.id,
    ...(title && { title: truncate(normalizeWhitespace(title), MAX_TITLE_CHARS) }),
    ...(updatedAt && { updatedAt }),
  };
};

const hasTitleMetadata = (candidates: BotTopicContinuationCandidate[]): boolean =>
  candidates.some((c) => Boolean(c.title?.trim() || c.description?.trim()));

const runClassifierWithTimeout = async (
  ai: AiGenerationService,
  modelConfig: { model: string; provider: string },
  input: BotTopicContinuationInput,
  agentId: string,
): Promise<TopicContinuationDecision> => {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(
      new Error(`Topic continuation classifier timed out after ${CLASSIFIER_TIMEOUT_MS}ms`),
    );
  }, CLASSIFIER_TIMEOUT_MS);

  try {
    const { messages } = chainBotTopicContinuation(input);
    const raw = await ai.generateObject(
      {
        messages,
        model: modelConfig.model,
        provider: modelConfig.provider,
        schema: BOT_TOPIC_CONTINUATION_JSON_SCHEMA,
      },
      {
        metadata: { trigger: RequestTrigger.Bot },
        signal: controller.signal,
        tracing: {
          agentId,
          promptVersion: BOT_TOPIC_CONTINUATION_PROMPT_VERSION,
          scenario: TRACING_SCENARIOS.BotTopicContinuation,
          schemaName: BOT_TOPIC_CONTINUATION_JSON_SCHEMA.name,
        } satisfies TracingOptions,
      },
    );

    return TopicContinuationSchema.parse(raw);
  } finally {
    clearTimeout(timer);
  }
};

const fetchUntaggedChannelContext = async (
  thread: Thread<ThreadState> | undefined,
  incomingMessageId: string | undefined,
): Promise<string[]> => {
  const fetchMessages = thread?.adapter?.fetchMessages;
  if (!thread || typeof fetchMessages !== 'function') return [];

  try {
    const fetched = await fetchMessages.call(thread.adapter, thread.id, {
      limit: CHANNEL_CONTEXT_FETCH_LIMIT,
    });
    const rawMessages = Array.isArray(fetched?.messages)
      ? fetched.messages
      : Array.isArray(fetched)
        ? fetched
        : [];

    const lines: string[] = [];
    for (const msg of rawMessages) {
      if (!msg || (incomingMessageId && msg.id === incomingMessageId)) continue;
      const text = normalizeWhitespace(typeof msg.text === 'string' ? msg.text : '');
      if (!text) continue;
      const author =
        msg.author?.fullName || msg.author?.userName || (msg.author?.isBot ? 'assistant' : 'user');
      lines.push(truncate(`${author}: ${text}`, MAX_HISTORY_LINE_CHARS));
    }
    return lines;
  } catch (error) {
    log('fetchUntaggedChannelContext failed: %O', error);
    return [];
  }
};

const loadTopicModelConfig = async (
  db: LobeChatDatabase,
  userId: string,
): Promise<{ model: string; provider: string }> => {
  try {
    const userModel = new UserModel(db, userId);
    const settings = await userModel.getUserSettings();
    const taskConfig = (settings?.systemAgent as Record<string, any> | undefined)?.topic;
    return resolveSystemAgentModelConfig({ taskConfig, taskKey: 'topic' });
  } catch (error) {
    log('loadTopicModelConfig failed, using default topic config: %O', error);
    return resolveSystemAgentModelConfig({ taskKey: 'topic' });
  }
};

/**
 * Two-stage bot topic continuation resolver:
 * 1. Title stage: check recent candidate topics for this bot thread using only
 *    titles and descriptions. Short-circuit to `continue` only on high
 *    confidence (>= 0.75) with a valid candidate topicId.
 * 2. Context stage: when titles are absent, uncertain, or low-confidence (or
 *    even return `new`), fetch at least 5 recent messages (up to 10 from the DB
 *    across candidate topics, supplemented best-effort by `adapter.fetchMessages`
 *    when fewer than 5 DB rows exist) and re-classify.
 *
 * Always fails open to `{ action: 'new', reason }` and never throws.
 */
export const resolveTopicContinuation = async (
  params: ResolveTopicContinuationParams,
): Promise<ResolveTopicContinuationResult> => {
  const {
    agentId,
    cachedTopic,
    client,
    db,
    message,
    platformThreadId,
    thread,
    userId,
    workspaceId,
  } = params;

  if (!platformThreadId) {
    return { action: 'new', reason: 'no_platform_thread_id' };
  }

  let candidateTopics: TopicItem[];
  try {
    const topicModel = new TopicModel(db, userId, workspaceId);
    const recent = await topicModel.findRecentByBotThread(platformThreadId, {
      limit: CANDIDATE_TOPIC_LIMIT,
    });

    const deduped = new Map<string, TopicItem>();
    for (const topic of recent) {
      if (topic?.id) deduped.set(topic.id, topic);
    }
    if (cachedTopic?.id) {
      deduped.set(cachedTopic.id, cachedTopic);
    }

    candidateTopics = [...deduped.values()]
      .filter((topic) => topic.agentId === agentId)
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
      .slice(0, CANDIDATE_TOPIC_LIMIT);
  } catch (error) {
    log('resolveTopicContinuation: failed to load candidate topics: %O', error);
    return { action: 'new', reason: 'candidate_lookup_error' };
  }

  if (candidateTopics.length === 0) {
    return { action: 'new', reason: 'no_candidates' };
  }

  const candidateIds = new Set(candidateTopics.map((topic) => topic.id));
  const candidates = candidateTopics.map(toCandidate);
  const incomingMessage = normalizeIncomingText(message, client);

  const ai = new AiGenerationService(db, userId, workspaceId);
  const modelConfig = await loadTopicModelConfig(db, userId);

  // Stage 1: Title/description match (skipped if no candidate has title/description).
  if (hasTitleMetadata(candidates)) {
    try {
      const titleDecision = await runClassifierWithTimeout(
        ai,
        modelConfig,
        {
          candidates,
          incomingMessage,
          stage: 'title',
        },
        agentId,
      );

      if (
        titleDecision.decision === 'continue' &&
        titleDecision.topicId !== null &&
        candidateIds.has(titleDecision.topicId) &&
        titleDecision.confidence >= TITLE_MATCH_CONFIDENCE_THRESHOLD
      ) {
        log(
          'resolveTopicContinuation: stage1 continue topicId=%s confidence=%.2f',
          titleDecision.topicId,
          titleDecision.confidence,
        );
        return {
          action: 'continue',
          confidence: titleDecision.confidence,
          reason: titleDecision.reason,
          stage: 'title',
          topicId: titleDecision.topicId,
        };
      }

      log(
        'resolveTopicContinuation: stage1 fell through (decision=%s topicId=%s confidence=%.2f)',
        titleDecision.decision,
        titleDecision.topicId,
        titleDecision.confidence,
      );
    } catch (error) {
      log('resolveTopicContinuation: stage1 classifier error: %O', error);
      return { action: 'new', reason: 'stage1_classifier_error' };
    }
  }

  // Stage 2: Message history context match.
  let recentMessages: BotTopicContinuationContextMessage[] = [];
  try {
    const messageModel = new MessageModel(db, userId, workspaceId);
    const dbMessages = await messageModel.queryRecentMessagesByTopics([...candidateIds], {
      limit: FALLBACK_CONTEXT_MESSAGE_LIMIT,
    });
    recentMessages = dbMessages.map((msg) => ({
      content: truncate(stripSpeakerTag(normalizeWhitespace(msg.content)), MAX_HISTORY_LINE_CHARS),
      createdAt: msg.createdAt ? new Date(msg.createdAt).toISOString() : undefined,
      role: msg.role,
      topicId: msg.topicId,
    }));
  } catch (error) {
    log('resolveTopicContinuation: failed to query recent topic messages: %O', error);
  }

  let channelContext: string[] = [];
  if (recentMessages.length < MIN_FALLBACK_CONTEXT_MESSAGES) {
    channelContext = await fetchUntaggedChannelContext(thread, message.id);
  }

  if (recentMessages.length === 0 && channelContext.length === 0) {
    return { action: 'new', reason: 'no_context_messages' };
  }

  try {
    const contextDecision = await runClassifierWithTimeout(
      ai,
      modelConfig,
      {
        candidates,
        channelContext: channelContext.length > 0 ? channelContext : undefined,
        incomingMessage,
        recentMessages: recentMessages.length > 0 ? recentMessages : undefined,
        stage: 'context',
      },
      agentId,
    );

    if (
      contextDecision.decision === 'continue' &&
      contextDecision.topicId !== null &&
      candidateIds.has(contextDecision.topicId) &&
      contextDecision.confidence >= CONTEXT_MATCH_CONFIDENCE_THRESHOLD
    ) {
      log(
        'resolveTopicContinuation: stage2 continue topicId=%s confidence=%.2f',
        contextDecision.topicId,
        contextDecision.confidence,
      );
      return {
        action: 'continue',
        confidence: contextDecision.confidence,
        reason: contextDecision.reason,
        stage: 'context',
        topicId: contextDecision.topicId,
      };
    }

    return {
      action: 'new',
      reason:
        contextDecision.decision === 'continue' &&
        contextDecision.topicId !== null &&
        !candidateIds.has(contextDecision.topicId)
          ? 'invalid_topic_id'
          : contextDecision.reason || contextDecision.decision,
    };
  } catch (error) {
    log('resolveTopicContinuation: stage2 classifier error: %O', error);
    return { action: 'new', reason: 'stage2_classifier_error' };
  }
};
