#!/usr/bin/env node
/**
 * planners-fact-check 唯一深模块 CLI（source-index/3.0.0 + fact-audit/1.1.0，只读兼容 2.1.0 / 2.0.0）。
 *
 * 子命令群：
 *   ledger   init | register | register-batch | blind-spot | import-analysis | stamp | validate
 *   surface  预扫成品枚举事实候选项与孤儿数字
 *   audit    校验 fact-audit/1.1.0 草稿（允许未修正项，供作者返修）
 *   gate     执行交付硬门禁（连带校验来源台账、四重确定性门禁全开、零降级绕过）
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CliExit, cliFail } from './lib/cli-args.mjs';
import { runLedgerCommand } from './lib/source-index-core.mjs';
import { runSurfaceCommand } from './lib/surface-core.mjs';
import { runAuditOrGateCommand } from './lib/audit-core.mjs';

export const ROOT_HELP = `用法：
  node fact-check.mjs <命令> [子命令] [参数]
  node fact-check.mjs <命令> --help
  node fact-check.mjs --help

命令：
  ledger    管理与校验来源台账（init / register / register-batch / blind-spot / import-analysis / stamp / validate）
  surface   预扫成品并比对来源台账捕获孤儿数字（含中文数字/成数与 verified_analysis 结构化指标）
  audit     校验 fact-audit/1.1.0 核查文件（草稿模式：输出待修项供返修）
  gate      执行 fact-audit/1.1.0 交付硬门禁（强制来源台账合法、预扫绑定、孤儿交待、算式复算与零未解错误）
`;

export async function runFactCheckCli(argv, options = {}) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    return { code: 0, stdout: ROOT_HELP.trimEnd() };
  }
  if (cmd === 'ledger') return runLedgerCommand(rest, options);
  if (cmd === 'surface') return runSurfaceCommand(rest, options);
  if (cmd === 'audit') return runAuditOrGateCommand(rest, { gate: false, ...options });
  if (cmd === 'gate') return runAuditOrGateCommand(rest, { gate: true, ...options });
  cliFail(`未知命令：${cmd}\n\n${ROOT_HELP.trimEnd()}`);
}

export async function main(argv = process.argv.slice(2)) {
  try {
    const res = await runFactCheckCli(argv);
    if (res?.stdout !== undefined && res?.stdout !== null) console.log(res.stdout);
    if (res?.stderr !== undefined && res?.stderr !== null) console.error(res.stderr);
    process.exit(res?.code ?? 0);
  } catch (err) {
    if (err instanceof CliExit) {
      if (err.stdout !== null) console.log(err.stdout);
      if (err.stderr !== null) console.error(err.stderr);
      process.exit(err.code);
    }
    console.error(err?.message || String(err));
    process.exit(2);
  }
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  await main();
}
