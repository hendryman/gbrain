#!/usr/bin/env node
import { Command } from 'commander';
import { readFile } from 'node:fs/promises';
import { initAuth, authStatus } from './auth.js';
import { createDraft, sendMessage, listSendAs } from './gmail.js';
import { listTaskLists, createTask, listTasks } from './tasks.js';
import { GoogleApiError } from './types.js';

async function main(argv: string[]): Promise<number> {
  const program = new Command();
  program.name('google-api').description('gbrain Google API CLI');

  program
    .command('auth-init')
    .description('Run OAuth flow to set up Gmail + Tasks credentials')
    .action(async () => {
      await initAuth();
    });

  program
    .command('auth-status')
    .description('Show current auth configuration')
    .action(async () => {
      console.log(JSON.stringify(await authStatus(), null, 2));
    });

  program
    .command('gmail-sendas')
    .description('List Gmail send-as aliases')
    .action(async () => {
      console.log(JSON.stringify(await listSendAs(), null, 2));
    });

  program
    .command('gmail-draft')
    .description('Create a Gmail draft')
    .requiredOption('--to <addr>')
    .requiredOption('--subject <s>')
    .option('--body-file <path>')
    .option('--body-text <s>')
    .option('--from <addr>')
    .option('--thread-id <id>')
    .option('--in-reply-to <id>')
    .action(async (opts) => {
      const bodyText = opts.bodyFile ? await readFile(opts.bodyFile, 'utf8') : opts.bodyText;
      if (!bodyText) {
        console.error('Provide --body-file or --body-text');
        process.exit(1);
      }
      const draft = await createDraft({
        to: opts.to,
        subject: opts.subject,
        bodyText,
        from: opts.from,
        threadId: opts.threadId,
        inReplyTo: opts.inReplyTo,
      });
      console.log(JSON.stringify(draft, null, 2));
    });

  program
    .command('gmail-send')
    .description('Send a Gmail message directly')
    .requiredOption('--to <addr>')
    .requiredOption('--subject <s>')
    .option('--body-file <path>')
    .option('--body-text <s>')
    .option('--from <addr>')
    .action(async (opts) => {
      const bodyText = opts.bodyFile ? await readFile(opts.bodyFile, 'utf8') : opts.bodyText;
      if (!bodyText) {
        console.error('Provide --body-file or --body-text');
        process.exit(1);
      }
      const sent = await sendMessage({
        to: opts.to,
        subject: opts.subject,
        bodyText,
        from: opts.from,
      });
      console.log(JSON.stringify(sent, null, 2));
    });

  program
    .command('tasks-lists')
    .description('List task lists')
    .action(async () => {
      console.log(JSON.stringify(await listTaskLists(), null, 2));
    });

  program
    .command('tasks-create')
    .description('Create a task in a list')
    .requiredOption('--list-id <id>')
    .requiredOption('--title <t>')
    .option('--notes <n>')
    .option('--due <date>')
    .action(async (opts) => {
      const task = await createTask(opts.listId, { title: opts.title, notes: opts.notes, due: opts.due });
      console.log(JSON.stringify(task, null, 2));
    });

  try {
    await program.parseAsync(argv);
    return 0;
  } catch (e) {
    if (e instanceof GoogleApiError) {
      console.error(`Error [${e.reason}]: ${e.message}`);
      return 1;
    }
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
}

const exitCode = await main(process.argv);
process.exit(exitCode);
