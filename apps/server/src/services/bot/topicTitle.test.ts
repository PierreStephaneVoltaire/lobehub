import { describe, expect, it } from 'vitest';

import { buildBotFallbackTopicTitle, stripBotPromptMetadata } from './topicTitle';

describe('stripBotPromptMetadata', () => {
  it('strips leading speaker and referenced_message tags and collapses whitespace', () => {
    const prompt =
      '<speaker id="400" username="sir_simpalot" nickname="SirSimpalot" avatar="abc" />\n' +
      '<referenced_message sender="bot">earlier reply</referenced_message>\n' +
      'right now i am using   gpt-6-luna\nwith mode decisions';

    expect(stripBotPromptMetadata(prompt)).toBe(
      'right now i am using gpt-6-luna with mode decisions',
    );
  });

  it('returns empty string when prompt has only metadata tags', () => {
    expect(stripBotPromptMetadata('<speaker id="1" username="u" />\n   ')).toBe('');
  });
});

describe('buildBotFallbackTopicTitle', () => {
  it('prefers an explicit user-set thread name', () => {
    expect(
      buildBotFallbackTopicTitle({
        channelName: 'general',
        threadName: 'Cardio logging plan',
        userPrompt: '<speaker id="1" /> something else',
      }),
    ).toBe('Cardio logging plan');
  });

  it('builds a clean snippet from a DM user prompt without speaker XML', () => {
    const title = buildBotFallbackTopicTitle({
      userPrompt:
        '<speaker id="400" username="sir_simpalot" />\nright now i\'m using gpt-6-luna with mode decisions from openrouter, are there cheaper options?',
    });

    expect(title).toBe("right now i'm using gpt-6-luna with mode...");
    expect(title).not.toContain('<speaker');
  });

  it('prefixes with #channel when a guild channel name is present', () => {
    const title = buildBotFallbackTopicTitle({
      channelName: 'powerlifting',
      userPrompt: '<speaker id="400" />\ncheck my squat progression for block 3',
    });

    expect(title).toBe('#powerlifting · check my squat progression for...');
  });

  it('falls back to #channel when prompt text is empty', () => {
    expect(
      buildBotFallbackTopicTitle({
        channelName: 'general',
        userPrompt: '<speaker id="400" />\n',
      }),
    ).toBe('#general');
  });

  it('returns undefined when neither thread, channel, nor prompt text is available', () => {
    expect(buildBotFallbackTopicTitle({ userPrompt: '<speaker id="400" />  ' })).toBeUndefined();
  });
});
