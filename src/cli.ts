#!/usr/bin/env node
import { Command } from 'commander';
import { loadConfig, saveConfig, type BridgeConfig } from './config.js';
import { Bridge } from './bridge.js';

const program = new Command();

program
  .name('feishu-codex')
  .description('Lightweight Feishu/Lark bridge for local Codex CLI')
  .version('0.1.0');

program
  .command('init')
  .description('Write a minimal config file')
  .requiredOption('--app-id <appId>', 'Feishu app id')
  .requiredOption('--app-secret <appSecret>', 'Feishu app secret')
  .option('-c, --config <path>', 'Config path')
  .option('--codex-bin <path>', 'Codex executable', 'codex')
  .option('--cwd <path>', 'Default Codex working directory', process.cwd())
  .option('--reply-mode <mode>', 'Reply mode: text or card', 'text')
  .option('--card-color <color>', 'Feishu card header color template', 'blue')
  .option('--answer-groups-without-mention', 'Reply in groups even when the bot is not mentioned')
  .action(async (options) => {
    const config: BridgeConfig = {
      appId: options.appId,
      appSecret: options.appSecret,
      codexBin: options.codexBin,
      defaultCwd: options.cwd,
      requireMentionInGroup: !options.answerGroupsWithoutMention,
      ackDelayMs: 0,
      debounceMs: 2000,
      replyMode: options.replyMode === 'card' ? 'card' : 'text',
      cardColor: options.cardColor,
    };
    await saveConfig(config, options.config);
    console.log(`Config written to ${options.config ?? '~/.feishu-codex-cli-bridge/config.json'}`);
  });

program
  .command('run')
  .description('Run the bridge in the foreground')
  .option('-c, --config <path>', 'Config path')
  .action(async (options) => {
    const config = await loadConfig(options.config);
    await new Bridge(config).start();
  });

program.parseAsync().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
