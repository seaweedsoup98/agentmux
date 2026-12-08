import assert from 'node:assert/strict';
import test from 'node:test';
import { formatCommand, quoteArg } from '../src/cli/shell-quote.js';

test('quoteArg follows PowerShell rules on win32', () => {
  assert.equal(quoteArg('npm', 'win32'), 'npm');
  assert.equal(quoteArg('C:\\agentmux\\dist\\index.js', 'win32'), 'C:\\agentmux\\dist\\index.js');
  assert.equal(quoteArg('agentmux@agentmux', 'win32'), 'agentmux@agentmux');
  assert.equal(quoteArg('seaweedsoup98/agentmux@main', 'win32'), 'seaweedsoup98/agentmux@main');

  // Leading @ triggers PowerShell splatting unless quoted.
  assert.equal(quoteArg('@jiho.ko/agentmux@0.6.0', 'win32'), '"@jiho.ko/agentmux@0.6.0"');
  assert.equal(quoteArg('@openai/codex', 'win32'), '"@openai/codex"');
  assert.equal(quoteArg('@anthropic-ai/claude-code', 'win32'), '"@anthropic-ai/claude-code"');

  // Spaces, ampersands, empty strings, and single quotes without ", $, `, % use double quotes.
  assert.equal(quoteArg('C:\\Program Files\\nodejs\\node.exe', 'win32'), '"C:\\Program Files\\nodejs\\node.exe"');
  assert.equal(quoteArg('a&b', 'win32'), '"a&b"');
  assert.equal(quoteArg("it's ok", 'win32'), '"it\'s ok"');
  assert.equal(quoteArg('', 'win32'), '""');

  // $, `, %, or " fall back to single quotes with '' escaping.
  assert.equal(quoteArg('$HOME', 'win32'), "'$HOME'");
  assert.equal(quoteArg("$env:PATH 'x'", 'win32'), "'$env:PATH ''x'''");
  assert.equal(quoteArg('a`nb', 'win32'), "'a`nb'");
  assert.equal(quoteArg('%APPDATA%', 'win32'), "'%APPDATA%'");
  assert.equal(quoteArg('say "hi" & \'bye\'', 'win32'), "'say \"hi\" & ''bye'''");
});

test('quoteArg follows POSIX sh single-quote rules off win32', () => {
  for (const platform of ['linux', 'darwin'] as const) {
    assert.equal(quoteArg('npm', platform), 'npm');
    assert.equal(quoteArg('@jiho.ko/agentmux@0.6.0', platform), '@jiho.ko/agentmux@0.6.0');
    assert.equal(quoteArg('/usr/local/bin/node', platform), '/usr/local/bin/node');

    assert.equal(quoteArg('/my dir/node', platform), "'/my dir/node'");
    assert.equal(quoteArg('$HOME', platform), "'$HOME'");
    assert.equal(quoteArg('a&b', platform), "'a&b'");
    assert.equal(quoteArg("it's", platform), "'it'\\''s'");
    assert.equal(quoteArg('say "hi"', platform), "'say \"hi\"'");
    assert.equal(quoteArg('', platform), "''");
  }
});

test('formatCommand prefixes & on win32 only when the executable itself needed quoting', () => {
  assert.equal(
    formatCommand(['npm', 'install', '-g', '@jiho.ko/agentmux@0.6.0'], 'win32'),
    'npm install -g "@jiho.ko/agentmux@0.6.0"',
  );
  assert.equal(
    formatCommand(['C:\\Program Files\\nodejs\\node.exe', 'C:\\agentmux\\dist\\index.js'], 'win32'),
    '& "C:\\Program Files\\nodejs\\node.exe" C:\\agentmux\\dist\\index.js',
  );
  assert.equal(
    formatCommand(['C:\\$dir\\node.exe', 'index.js'], 'win32'),
    "& 'C:\\$dir\\node.exe' index.js",
  );
  assert.equal(
    formatCommand(['&tool.exe', 'a&b'], 'win32'),
    '& "&tool.exe" "a&b"',
  );
  assert.equal(
    formatCommand(['@tool', 'arg'], 'win32'),
    '& "@tool" arg',
  );
  assert.equal(formatCommand(['node', 'index.js'], 'win32'), 'node index.js');
  assert.equal(formatCommand([], 'win32'), '');
});

test('formatCommand uses sh rules off win32 without & prefix', () => {
  assert.equal(
    formatCommand(['/my dir/node', 'a&b', '$x', "it's"], 'linux'),
    "'/my dir/node' 'a&b' '$x' 'it'\\''s'",
  );
  assert.equal(
    formatCommand(['npm', 'install', '-g', '@jiho.ko/agentmux@0.6.0'], 'darwin'),
    'npm install -g @jiho.ko/agentmux@0.6.0',
  );
  assert.equal(
    formatCommand(['FOO=bar', 'arg'], 'linux'),
    "'FOO=bar' arg",
  );
  assert.equal(formatCommand([], 'linux'), '');
});
