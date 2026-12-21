// reply-actions-question.test.mjs — a being's "/question #<id> <text>" is a reply ACTION like /reply: its text runs on over
// the lines below (numbered "1. …" lines are its choices, made by boot's limb), it is stripped from the prose. The older
// "/ask <question>" (the advice channel, mode: auto) is a different action and parses exactly as before.
import { describe, it, expect } from 'vitest';
import { parseReplyActions, ACTION_VERBS } from '../src/spine/reply-actions.mjs';

const EV = { surface: 'whatsapp', chatId: 'c1' };
const parse = (t, o = {}) => parseReplyActions(t, EV, o);

describe('/question as a parsed action', () => {
  it('is a verb; the text runs on over the numbered lines, to the next action or the end', () => {
    expect(ACTION_VERBS.has('question')).toBe(true);
    const r = parse('Hi.\n/question #5 ¿1 o 2?\n1. a\n2. b\n/react #3 👍');
    expect(r.prose).toBe('Hi.');
    expect(r.run).toEqual([
      { type: 'question', chatId: 'c1', targetId: '5', text: '¿1 o 2?\n1. a\n2. b' },
      { type: 'react', chatId: 'c1', targetId: '3', emoji: '👍' },
    ]);
  });

  it('malformed (no id, no text, a placeholder) is stripped with a reason, never run', () => {
    for (const line of ['/question', '/question #5', '/question 5 hola', '/question #<id> <text>']) {
      const r = parse(`Hi.\n${line}`);
      expect(r.run, line).toEqual([]);
      expect(r.stripped, line).toHaveLength(1);
      expect(r.stripped[0].reason).toMatch(/^question:/);
    }
  });
});

describe('the advice /ask is unchanged', () => {
  it('one line, the whole rest is the question; the lines below stay prose; a leading #id is just part of the question', () => {
    expect(parse('/ask ¿vendo?\n1. a').run).toEqual([{ type: 'ask', chatId: 'c1', question: '¿vendo?' }]);
    expect(parse('/ask ¿vendo?\n1. a').prose).toBe('1. a');
    expect(parse('/ask #5 ¿vendo?').run).toEqual([{ type: 'ask', chatId: 'c1', question: '#5 ¿vendo?' }]);
    expect(parse('/ask').stripped).toHaveLength(1);
  });
});
