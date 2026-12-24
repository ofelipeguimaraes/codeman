// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { ALERT_LANGUAGES } from '../src/telegram-alerts.js';
import { COMMAND_TEXT, COMMANDS, MODEL_NAME, muteTime, parseCommand } from '../src/telegram-commands.js';

const HOUR = 3_600_000;

it('has the same words in every language, and one name per action', () => {
  const keys = Object.keys(COMMAND_TEXT.en).sort();
  for (const language of ALERT_LANGUAGES) {
    expect(Object.keys(COMMAND_TEXT[language]).sort()).toEqual(keys);
    const actions = Object.values(COMMANDS[language]);
    expect(new Set(actions).size).toBe(actions.length);
    for (const action of actions) expect(COMMAND_TEXT[language][`${action}Help`]).toBeTruthy();
  }
});

describe('parseCommand', () => {
  it('takes words only where they mean something', () => {
    expect(parseCommand('/Renomear@bot  Nota\nfiscal ', 'pt-BR')).toEqual({ action: 'rename', text: 'Nota fiscal' });
    expect(parseCommand('/tela', 'pt-BR')).toEqual({ action: 'answer', text: '' });
    for (const text of ['/fechar o arquivo', '/tela inicial quebrada', '/screen', '/toString', '/', 'nova', '/home/x']) {
      expect(parseCommand(text, 'pt-BR'), text).toBeUndefined();
    }
  });
});

it.each([
  ['', HOUR],
  ['30', HOUR / 2],
  ['30m', HOUR / 2],
  ['45 minutos', 0.75 * HOUR],
  ['2h', 2 * HOUR],
  ['1h30', 1.5 * HOUR],
  ['1 dia', 24 * HOUR],
  ['2 小时', 2 * HOUR],
  ['90d', 7 * 24 * HOUR],
  ['0', 0],
  ['sempre', undefined],
  ['-5', undefined],
])('reads the time %j', (text, ms) => {
  expect(muteTime(text)).toBe(ms);
});

it('lets only a model name through', () => {
  for (const name of ['opus', 'opus[1m]', 'claude-opus-5-6', 'gpt-5.5']) expect(name).toMatch(MODEL_NAME);
  for (const name of ['-x', 'a b', 'a;b', '`id`', '$(id)']) expect(name).not.toMatch(MODEL_NAME);
});
