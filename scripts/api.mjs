/**
 * planners-fact-check 薄 ESM 进程内编程入口（与 scripts/fact-check.mjs CLI 语义 100% 同构）。
 *
 * 供同盘兄弟 Skill（planners-quali-box / planners-quanti-box）与高频回归评测通过
 * `await import(pathToFileURL(apiPath).href)` 直接进程内调用，消除 Node 子进程冷启税并
 * 复用进程内已缓存的 JSON Schema 与预编译正则；外部 CLI 合约保持 100% 不变。
 */
import { CliExit } from './lib/cli-args.mjs';
import { runFactCheckCli } from './fact-check.mjs';

export const FACT_CHECK_API_VERSION = '1.0.0';

function normalizeStream(value) {
  if (value === undefined || value === null) return '';
  return `${value}\n`;
}

function tryParseJson(stdout) {
  if (!stdout) return null;
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

/**
 * 以与 `node scripts/fact-check.mjs <...argv>` 100% 等价的行为在当前进程内执行命令。
 *
 * @param {string[]} argv CLI 参数数组（不含 node 与脚本路径）
 * @param {{ cwd?: string, stdin?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<{ status: number, stdout: string, stderr: string, json: any }>}
 */
export async function runFactCheck(argv, options = {}) {
  const args = Array.isArray(argv) ? argv.map(String) : [];
  try {
    const res = await runFactCheckCli(args, options);
    const stdout = normalizeStream(res?.stdout);
    const stderr = normalizeStream(res?.stderr);
    return {
      status: res?.code ?? 0,
      stdout,
      stderr,
      json: tryParseJson(stdout),
    };
  } catch (err) {
    if (err instanceof CliExit) {
      const stdout = normalizeStream(err.stdout);
      const stderr = normalizeStream(err.stderr);
      return {
        status: err.code,
        stdout,
        stderr,
        json: tryParseJson(stdout),
      };
    }
    const stderr = normalizeStream(err?.message || String(err));
    return {
      status: 2,
      stdout: '',
      stderr,
      json: null,
    };
  }
}

export function runLedger(argv, options = {}) {
  return runFactCheck(['ledger', ...(Array.isArray(argv) ? argv : [])], options);
}

export function runSurface(argv, options = {}) {
  return runFactCheck(['surface', ...(Array.isArray(argv) ? argv : [])], options);
}

export function runAudit(argv, options = {}) {
  return runFactCheck(['audit', ...(Array.isArray(argv) ? argv : [])], options);
}

export function runGate(argv, options = {}) {
  return runFactCheck(['gate', ...(Array.isArray(argv) ? argv : [])], options);
}
