const MAX_FALLBACK_TITLE_LENGTH = 50;

const LEADING_SPEAKER_TAG_RE = /^\s*<speaker\b[^>]*\/>\s*/i;
const LEADING_REFERENCED_MESSAGE_RE = /^\s*<referenced_message\b[^>]*>[\s\S]*?<\/referenced_message>\s*/i;

/**
 * Strip bot prompt metadata wrappers (`<speaker ... />`, `<referenced_message>...</referenced_message>`)
 * and collapse whitespace so fallback topic titles read cleanly.
 */
export const stripBotPromptMetadata = (prompt: string): string => {
  let text = prompt;
  // Strip any sequence of leading speaker/referenced_message tags.
  for (;;) {
    const next = text
      .replace(LEADING_SPEAKER_TAG_RE, '')
      .replace(LEADING_REFERENCED_MESSAGE_RE, '');
    if (next === text) break;
    text = next;
  }
  return text.replaceAll(/\s+/g, ' ').trim();
};

const truncateTitle = (text: string, maxLength = MAX_FALLBACK_TITLE_LENGTH): string => {
  if (text.length <= maxLength) return text;
  const slice = text.slice(0, maxLength);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxLength * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}...`;
};

export interface BotFallbackTopicTitleParams {
  /** Platform channel name (e.g. Discord guild channel name, without leading `#`). */
  channelName?: string;
  /** User-set thread name (already filtered to exclude auto-generated `Thread <date>` names). */
  threadName?: string;
  /** Raw bot user prompt (may include `<speaker ... />` and `<referenced_message>` tags). */
  userPrompt?: string;
}

/**
 * Build a readable topic title for bot conversations when LLM title
 * summarization is unavailable or fails, so bot topics never stay blank
 * ("Default topic").
 */
export const buildBotFallbackTopicTitle = ({
  channelName,
  threadName,
  userPrompt,
}: BotFallbackTopicTitleParams): string | undefined => {
  const cleanThread = threadName?.trim();
  if (cleanThread) return cleanThread;

  const cleanChannel = channelName?.trim().replace(/^#/, '');
  const cleanPrompt = userPrompt ? stripBotPromptMetadata(userPrompt) : '';

  if (cleanPrompt) {
    if (cleanChannel) {
      const prefix = `#${cleanChannel} · `;
      const budget = Math.max(20, MAX_FALLBACK_TITLE_LENGTH - prefix.length);
      return `${prefix}${truncateTitle(cleanPrompt, budget)}`;
    }
    return truncateTitle(cleanPrompt);
  }

  if (cleanChannel) return `#${cleanChannel}`;
  return undefined;
};
