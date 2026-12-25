// Permission prompts parsed from real Claude Code screens (test/fixtures/prompts, captured from v2.1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parsePrompt, pickOption, answerKeys, answerIndexKeys, isPermission, inputBoxReady } from '../src/prompt.ts';

const fx = (name: string) => fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'prompts', name), 'utf8');
const DOWN = '\x1b[B', UP = '\x1b[A';

test('Bash command prompt', () => {
  const p = parsePrompt(fx('claude-bash.txt'))!;
  assert.equal(p.title, 'Bash command');
  assert.deepEqual(p.body, ['Create empty b.txt file', 'touch b.txt']);
  assert.equal(p.question, 'Do you want to proceed?');
  assert.deepEqual(p.options.map((o) => o.label), [
    'Yes',
    'Yes, and always allow access to /tmp/demo from this project',
    'Yes, and switch to auto mode · auto mode handles these prompts for you',
    'No',
  ]);
  assert.equal(p.options.findIndex((o) => o.selected), 0);
  assert.equal(pickOption(p, 'yes'), 0);
  assert.equal(pickOption(p, 'always'), 1, 'never the auto-mode switch');
  assert.equal(pickOption(p, 'no'), 3);
  assert.deepEqual(answerKeys(p, 'yes', false), ['\r']);
  assert.deepEqual(answerKeys(p, 'no', false), [DOWN, DOWN, DOWN, '\r']);
  assert.deepEqual(answerKeys(p, 'always', true), ['\x1bOB', '\r']);
});

test('Create file prompt (wrapped option, file name as body)', () => {
  const p = parsePrompt(fx('claude-write.txt'))!;
  assert.equal(p.title, 'Create file');
  assert.equal(p.body[0], 'a.txt');
  assert.equal(p.question, 'Do you want to create a.txt?');
  assert.equal(p.options.length, 3);
  assert.match(p.options[1].label, /^Yes, and switch to accept edits .* for this session \(shift\+tab\)$/);
  assert.equal(pickOption(p, 'always'), 1);
  assert.deepEqual(answerKeys(p, 'no', false), [DOWN, DOWN, '\r']);
});

test('folder trust dialog: unnumbered, default is "No, exit"', () => {
  const p = parsePrompt(fx('claude-trust.txt'))!;
  assert.deepEqual(p.options.map((o) => [o.label, o.selected]), [['No, exit', true], ['Yes, I trust this folder', false]]);
  assert.deepEqual(answerKeys(p, 'yes', false), [DOWN, '\r'], 'moves off "No, exit" before Enter');
  assert.deepEqual(answerKeys(p, 'no', false), ['\r']);
  assert.equal(pickOption(p, 'always'), -1);
});

test('codex trust prompt yes picks Trust and continue', () => {
  const p: any = { kind: 'menu', options: [{ label: 'Back', selected: true }, { label: 'Trust and continue', selected: false }] };
  assert.equal(pickOption(p, 'yes'), 1);
  assert.equal(pickOption({ ...p, options: [{ label: 'Back', selected: true }, { label: 'Trust and continue', selected: false }] }, 'no'), 0);
});

test('selection already moved, plain y/n prompts, and no prompt at all', () => {
  const moved = fx('claude-bash.txt').replace(' ❯ 1. Yes', '   1. Yes').replace('   4. No', ' ❯ 4. No');
  assert.deepEqual(answerKeys(parsePrompt(moved)!, 'yes', false), [UP, UP, UP, '\r']);
  const yn = parsePrompt('Run migration?\nThis will drop table users\nProceed? (y/n)')!;
  assert.equal(yn.kind, 'yn');
  assert.deepEqual(answerKeys(yn, 'no', false), ['n', '\r']);
  assert.equal(parsePrompt('⏺ Done.\n\n❯ \n'), null, 'an empty input prompt is not a menu');
});

test('waitingForAnswer: live menus and questions block, answered ones in the scrollback do not', async () => {
  const { waitingForAnswer } = await import('../src/agent.ts');
  assert.equal(waitingForAnswer(fx('claude-bash.txt')), true);
  assert.equal(waitingForAnswer(fx('claude-trust.txt')), true);
  assert.equal(waitingForAnswer('Do you want to proceed? (y/n)'), true);
  assert.equal(waitingForAnswer('Do you want to proceed? (y/n) y\napproved\n> '), false);
  assert.equal(waitingForAnswer('⏺ Bash(touch b.txt)\n  ⎿  Done\n\n❯ \n'), false);
});

// Claude Code's own choice dialogs (not permission questions), e.g. "Teach auto mode about your environment?": a framed
// option block with a selected ❯ line and a key-hint footer, often with the input box (and its typed text) drawn below.
// Read by structure, never by its wording: the ❯ input-box line below it is not the menu.
test('choice dialog (not a permission question): parsed and blocking, with or without the input box below', async () => {
  const { waitingForAnswer } = await import('../src/agent.ts');
  for (const f of ['claude-choice.txt', 'claude-choice-input.txt']) {
    const s = fx(f);
    assert.equal(waitingForAnswer(s), true, f);
    const p = parsePrompt(s)!;
    assert.equal(p.kind, 'menu', f);
    assert.deepEqual(p.options.map((o) => [o.label, o.selected]), [['Yes', true], ['Not now', false], ["Don't show again", false]], f);
    assert.equal(p.title, 'Teach auto mode about your environment?', f);
    assert.equal(p.question, 'Auto mode works better when it knows your environment. Takes about a minute.', f);
    assert.equal(isPermission(p), false, f);
    assert.deepEqual(answerIndexKeys(p, 1, false), [DOWN, '\r'], f);
    assert.deepEqual(answerIndexKeys(p, 2, true), ['\x1bOB', '\x1bOB', '\r'], f);
  }
  for (const f of ['claude-bash.txt', 'claude-write.txt', 'claude-trust.txt', 'codex-trust.txt']) assert.equal(isPermission(parsePrompt(fx(f))!), true, f);
});

test('choice dialog: answered, quoted in output, or real work below it does not block', async () => {
  const { waitingForAnswer } = await import('../src/agent.ts');
  const s = fx('claude-choice-input.txt');
  const box = s.slice(s.indexOf('─'.repeat(100) + '\n❯'));
  const [dialog] = s.split('\n' + '─'.repeat(100) + '\n❯');
  // answered: the transcript went on under it
  assert.equal(waitingForAnswer(dialog + '\n⏺ Bash(git status)\n  ⎿  clean\n\n' + box), false);
  // a working spinner under it
  assert.equal(waitingForAnswer(dialog + '\n✻ Working… (12s · esc to interrupt)\n\n' + box), false);
  // quoted inside the assistant's output (indented under a ⏺ line, no frame of its own at column 0)
  const quoted = '⏺ The screen showed:\n' + dialog.split('\n').slice(3).map((l) => '  ' + l).join('\n') + '\n\n' + box;
  assert.equal(waitingForAnswer(quoted), false);
  // the input box alone, with typed text in it, is no menu
  assert.equal(waitingForAnswer('⏺ Done.\n\n' + box), false);
});

test('inputBoxReady: the input box waiting at the bottom, by shape', () => {
  const rule = '─'.repeat(60);
  assert.equal(inputBoxReady(['✻ Welcome', '   *   ⠂', rule, '❯ Try "fix lint errors"', rule, '  ⏵⏵ auto mode on (shift+tab to cycle)'].join('\n')), true);
  assert.equal(inputBoxReady(['out', rule, '> a long prompt that', '  wraps onto a second line', rule, '', ''].join('\n')), true);
  assert.equal(inputBoxReady(['╭' + '─'.repeat(40) + '╮', '│ > │', '╰' + '─'.repeat(40) + '╯', '  ? for shortcuts'].join('\n')), true);
  assert.equal(inputBoxReady(fx('claude-choice-input.txt')), true);
  assert.equal(inputBoxReady(fx('cursor-login.txt')), false);
  assert.equal(inputBoxReady(['❯ text', rule, 'output under the box', 'more', 'more', 'more', 'more'].join('\n')), false);
  assert.equal(inputBoxReady([rule, 'plain text, no prompt mark', rule].join('\n')), false);
  assert.equal(inputBoxReady(''), false);
});
