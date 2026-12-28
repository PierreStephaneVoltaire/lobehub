import { isRecord } from '@lobechat/utils/object';

import type { InterventionAnswer } from '../../askUser/AskUserBridge';

export const antigravityWebTurn = '<lobehub_turn surface="web" />';

export const questionCardInstruction =
  'This turn is in LobeChat web. When you need a decision or approval, call the native ask_question tool in this turn with the actual choices before ending your reply. Wait for the answer. Never promise a card in prose or assume consent. If you cannot use the tool, ask the actual question directly.';

export const promisedQuestionCard = (text: string): boolean => {
  const reply = text.trim();
  if (/^\s*(?:>|\x60{3}|~~~)/m.test(reply)) return false;
  const directive =
    /(?:^|[.!?]\s+|\n)(?:please )?(?:pick|choose|select)\b[^.!?\n]{0,120}[.!?]?$/i.exec(reply)?.[0];
  if (!directive) return false;
  return (
    /\b(?:on|from|in) (?:the |this )?(?:choice )?card (?:below|here)\b/i.test(directive) ||
    (/\b(?:forgot|failed|neglected) to (?:attach|send|include|show) (?:the |a )?choice card\b/i.test(
      reply,
    ) &&
      /\b(?:how to proceed|an option|one)\b/i.test(directive))
  );
};

const question =
  'Antigravity did not send the choices. Clarifying starts a new turn with normal tool access and grants no approval for the proposed work.';
const clarifyId = ' clarify';
export const recoveryArgs = {
  questions: [
    {
      header: 'Missing choices',
      multiSelect: false,
      options: [
        { id: clarifyId, label: 'Clarify the options' },
        { id: ' stop', label: 'Stop here' },
      ],
      question,
    },
  ],
};

export const requestedClarification = (answer: InterventionAnswer): boolean =>
  !answer.cancelled &&
  isRecord(answer.result) &&
  Object.keys(answer.result).length === 1 &&
  answer.result[question] === clarifyId;

export const clarificationInstruction =
  'The user asked to clarify the missing choices only. No work is approved. Call only the native ask_question tool now with the original question and actual options. If those are unclear, ask for clarification in text. Do not take any other action.';
