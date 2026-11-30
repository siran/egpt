// transcript-unanswered.test.mjs — lastUnansweredLine: the last line in a transcript that nobody answered (/<handle> retry).
import { describe, it, expect } from 'vitest';
import { lastUnansweredLine } from '../src/transcript-log.mjs';
import { dayBoundary } from '../src/dispatch-line.mjs';

const FRONT = '---\nname: room\nchat_id: c-1\nsurface: whatsapp\nslug: room\n---\n';
const file = (...blocks) => `${FRONT}${blocks.join('\n\n')}\n\n`;
const IN = (who, time, body, id = '') => `${who}@[room].wa (${time})${id ? ` #${id}` : ''}: ${body}`;
const opts = { beings: ['Edu', 'edu', 'ed'] };

describe('lastUnansweredLine', () => {
  it('a being replied after the last line: nothing to answer', () => {
    expect(lastUnansweredLine(file(IN('Ana', '13:00', 'hola'), IN('Edu', '13:01', 'buenas')), opts)).toBeNull();
  });
  it('the line after the last reply is the one, with its time, id and whole body', () => {
    const text = file(IN('Ana', '13:00', 'hola'), IN('Edu', '13:01', 'buenas'), IN('Beto', '13:10', 'otra cosa', '77'), 'segundo párrafo');
    expect(lastUnansweredLine(text, opts)).toEqual({ sender: 'Beto', time: '13:10', id: '77', replyToId: null, body: 'otra cosa\n\nsegundo párrafo' });
  });
  it('a command, a stage-direction, a nameless line and a day marker in between do not count as the line or as its reply', () => {
    const text = file(IN('Edu', '13:01', 'buenas'), IN('Beto', '13:10', 'otra cosa'), dayBoundary(Date.UTC(2026, 10, 30, 12), 'UTC'), '[ Ana@[room].wa (13:11): reacted 👍 to #77 ]', IN('Ana', '13:12', '/edu retry'), IN('someone', '13:12', 'retrying the line from 13:10'));
    expect(lastUnansweredLine(text, opts)).toMatchObject({ sender: 'Beto', time: '13:10', body: 'otra cosa' });
  });
  it('a skipped speaker (a chatbox\'s team) never hides the line, and a reply ref is taken off the body', () => {
    const text = file(IN('visitor', '09:00', '[re #5] hola', '9'), IN('Ana', '09:01', 'un momento'));
    expect(lastUnansweredLine(text, { ...opts, skip: (who) => who !== 'visitor' })).toMatchObject({ sender: 'visitor', replyToId: '5', body: 'hola' });
  });
  it('no entries, or only commands: null', () => {
    expect(lastUnansweredLine(FRONT, opts)).toBeNull();
    expect(lastUnansweredLine(file(IN('Ana', '13:12', '/edu retry')), opts)).toBeNull();
  });
});
