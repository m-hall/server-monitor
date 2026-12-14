#!/usr/bin/env node
// Creates or replaces the single login for the monitor. Usage: npm run set-password
// Non-interactive (e.g. scripts): printf 'username\npassword\n' | npm run set-password

import readline from 'node:readline';
import { ConfigStore } from '../src/config.ts';
import { hashPassword, saveUser, MIN_PASSWORD_LENGTH } from '../src/auth.ts';

function askHidden(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buf = '';
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          return resolve(buf);
        }
        if (ch === '\u0003') {
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function readAnswers(): Promise<{ username: string; password: string; again: string }> {
  if (process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const username = await new Promise<string>((r) => rl.question('Username: ', r));
    rl.close();
    const password = await askHidden('Password: ');
    const again = await askHidden('Repeat password: ');
    return { username: username.trim(), password, again };
  }
  const lines = [];
  for await (const line of readline.createInterface({ input: process.stdin })) lines.push(line);
  return { username: (lines[0] || '').trim(), password: lines[1] || '', again: lines[1] || '' };
}

async function main(): Promise<void> {
  const { config } = new ConfigStore(process.env.MONITOR_CONFIG || undefined); // creates config.json on first use
  const { username, password, again } = await readAnswers();
  if (!username) throw new Error('Username cannot be empty.');
  if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  if (password.length > 1024) throw new Error('Password is too long (max 1024 characters).');
  if (password !== again) throw new Error('Passwords do not match.');
  saveUser(config.server.dataDir, username, await hashPassword(password));
  console.log(`Saved login for "${username}" in ${config.server.dataDir}/users.json`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
