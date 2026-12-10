/**
 * 安全的衍生算式确定性复算器（零 eval / 零 new Function）。
 *
 * 支持：
 *   - op: ratio | pct | growth | diff | sum | product
 *   - formula: 仅含数字、百分号、四则运算符与括号的安全递归下降表达式
 *   - 容差比较与 reported / recomputed / agrees 一致性验证
 */
import { isBlank } from './json-hash.mjs';

export function parseScalar(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw new Error(`非法数字：${raw}`);
    const s = String(raw);
    const dot = s.indexOf('.');
    return { rawNum: raw, decimalValue: raw, isPercent: false, decimals: dot >= 0 ? s.length - dot - 1 : 0 };
  }
  if (typeof raw !== 'string') throw new Error(`无法解析为数字：${JSON.stringify(raw)}`);
  let s = raw.trim().replace(/,/g, '');
  let isPercent = false;
  if (s.endsWith('%') || s.endsWith('％')) {
    isPercent = true;
    s = s.slice(0, -1).trim();
  }
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s)) {
    throw new Error(`非法数字字面：${JSON.stringify(raw)}`);
  }
  const rawNum = Number(s);
  if (!Number.isFinite(rawNum)) throw new Error(`数字溢出：${JSON.stringify(raw)}`);
  const dot = s.indexOf('.');
  const decimals = dot >= 0 ? s.length - dot - 1 : 0;
  return {
    rawNum,
    decimalValue: isPercent ? rawNum / 100 : rawNum,
    isPercent,
    decimals,
  };
}

function tokenizeFormula(expr) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if ('+-*/()'.includes(ch)) {
      tokens.push({ type: ch, value: ch });
      i += 1;
      continue;
    }
    if (/\d/.test(ch) || (ch === '.' && /\d/.test(expr[i + 1] || ''))) {
      let j = i;
      while (j < expr.length && /[\d.,]/.test(expr[j])) j += 1;
      let rawNum = expr.slice(i, j).replace(/,/g, '');
      if (!/^(?:\d+\.?\d*|\.\d+)$/.test(rawNum)) {
        throw new Error(`公式中存在非法数字：${expr.slice(i, j)}`);
      }
      let num = Number(rawNum);
      if (expr[j] === '%' || expr[j] === '％') {
        num /= 100;
        j += 1;
      }
      if (!Number.isFinite(num)) throw new Error(`公式中数字溢出：${rawNum}`);
      tokens.push({ type: 'NUM', value: num });
      i = j;
      continue;
    }
    throw new Error(`公式包含不允许的字符：${JSON.stringify(ch)}`);
  }
  return tokens;
}

export function evalSafeFormula(expr) {
  if (typeof expr !== 'string' || isBlank(expr)) {
    throw new Error('公式为空');
  }
  const tokens = tokenizeFormula(expr);
  if (!tokens.length) throw new Error('公式为空');
  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseExpr() {
    let left = parseTerm();
    while (peek() && (peek().type === '+' || peek().type === '-')) {
      const op = consume().type;
      const right = parseTerm();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  function parseTerm() {
    let left = parseFactor();
    while (peek() && (peek().type === '*' || peek().type === '/')) {
      const op = consume().type;
      const right = parseFactor();
      if (op === '/') {
        if (right === 0) throw new Error('公式出现除以 0');
        left /= right;
      } else {
        left *= right;
      }
    }
    return left;
  }

  function parseFactor() {
    const tok = peek();
    if (!tok) throw new Error('公式意外结束');
    if (tok.type === '+' || tok.type === '-') {
      consume();
      const val = parseFactor();
      return tok.type === '-' ? -val : val;
    }
    if (tok.type === '(') {
      consume();
      const val = parseExpr();
      if (!peek() || peek().type !== ')') throw new Error('公式缺少右括号 )');
      consume();
      return val;
    }
    if (tok.type === 'NUM') {
      consume();
      return tok.value;
    }
    throw new Error(`公式语法错误，意外符号：${tok.value}`);
  }

  const result = parseExpr();
  if (pos < tokens.length) {
    throw new Error(`公式尾部存在多余符号：${tokens[pos].value}`);
  }
  if (!Number.isFinite(result)) throw new Error('公式计算结果非有限数');
  return result;
}

const EXACT_TOL = 1e-9;
const MAX_RELATIVE_ERR = 0.05;

function valuesMatch(computed, targetRaw, { isPctScale, exactOp }) {
  const parsed = parseScalar(targetRaw);
  const targetNum = isPctScale ? parsed.rawNum : parsed.decimalValue;
  const targetDecimals = isPctScale
    ? parsed.decimals
    : parsed.isPercent
      ? parsed.decimals + 2
      : parsed.decimals;
  const tol = exactOp
    ? EXACT_TOL
    : Math.min(
      0.5 * (10 ** (-targetDecimals)) + 1e-12,
      Math.max(EXACT_TOL, Math.abs(computed) * MAX_RELATIVE_ERR),
    );
  return {
    matches: Math.abs(computed - targetNum) <= tol,
    computed,
    targetNum,
    tol,
  };
}

function computeStructured(check) {
  const op = check.op ?? null;
  if (!isBlank(check.formula)) {
    return { value: evalSafeFormula(check.formula), isPctScale: false, exactOp: false };
  }
  const hasNumDen = check.numerator !== undefined && check.numerator !== null
    && check.denominator !== undefined && check.denominator !== null;
  const hasValues = Array.isArray(check.values) && check.values.length > 0;

  if (op === 'sum' || op === 'product') {
    const nums = hasValues
      ? check.values.map((v) => parseScalar(v).decimalValue)
      : hasNumDen
        ? [parseScalar(check.numerator).decimalValue, parseScalar(check.denominator).decimalValue]
        : null;
    if (!nums || !nums.length) return null;
    const value = op === 'sum' ? nums.reduce((a, b) => a + b, 0) : nums.reduce((a, b) => a * b, 1);
    return { value, isPctScale: false, exactOp: true };
  }

  if (op === 'diff') {
    const pair = hasValues && check.values.length === 2
      ? check.values.map((v) => parseScalar(v).decimalValue)
      : hasNumDen
        ? [parseScalar(check.numerator).decimalValue, parseScalar(check.denominator).decimalValue]
        : null;
    if (!pair) return null;
    return { value: pair[0] - pair[1], isPctScale: false, exactOp: true };
  }

  if (!hasNumDen && !(hasValues && check.values.length === 2)) return null;
  const [a, b] = hasNumDen
    ? [parseScalar(check.numerator).decimalValue, parseScalar(check.denominator).decimalValue]
    : [parseScalar(check.values[0]).decimalValue, parseScalar(check.values[1]).decimalValue];

  if (b === 0) throw new Error('分母不能为 0');
  if (op === 'pct') return { value: (a / b) * 100, isPctScale: true, exactOp: false };
  if (op === 'growth') return { value: ((a - b) / b) * 100, isPctScale: true, exactOp: false };
  // ratio 或缺省 op（兼容 numerator/denominator 写法）
  return { value: a / b, isPctScale: false, exactOp: false };
}

export function verifyDerivedCheck(suspect, where, { strictCheckRequired, err, warn }) {
  const c = suspect.check;
  if (!c) {
    (strictCheckRequired ? err : warn)('derived_without_check', `${where} 是算出来的，但没把分子/分母/口径摊开`);
    return;
  }

  if (Object.prototype.hasOwnProperty.call(c, 'tolerance') && c.tolerance !== undefined) {
    err('derived_tolerance_forbidden', `${where} 不允许在 check 中自定义 tolerance（容差由脚本按末位显示精度与相对误差上限自动判定）`);
  }

  const hasReported = c.reported !== undefined && c.reported !== null && !(typeof c.reported === 'string' && isBlank(c.reported));
  const hasRecomputed = c.recomputed !== undefined && c.recomputed !== null && !(typeof c.recomputed === 'string' && isBlank(c.recomputed));
  if (!hasReported) {
    err('derived_reported_required', `${where} derived 的 check 必须提供可解析的 reported`);
  }
  if (!hasRecomputed) {
    err('derived_recomputed_required', `${where} derived 的 check 必须提供可解析的 recomputed`);
  }

  let computed = null;
  try {
    computed = computeStructured(c);
  } catch (e) {
    err('derived_formula_invalid', `${where} check 算式无效或不可计算：${e.message}`);
    return;
  }

  if (!computed && strictCheckRequired) {
    err('derived_check_incomplete', `${where} derived 的 check 缺少可复算的公式或分子/分母参数`);
    return;
  }

  if (hasRecomputed) {
    try {
      if (computed) {
        const cmp = valuesMatch(computed.value, c.recomputed, {
          isPctScale: computed.isPctScale,
          exactOp: computed.exactOp,
        });
        if (!cmp.matches) {
          err(
            'derived_recompute_mismatch',
            `${where} 脚本复算结果为 ${computed.value}，与声称的 recomputed=${JSON.stringify(c.recomputed)} 不一致`,
          );
        }
      } else {
        parseScalar(c.recomputed);
      }
    } catch (e) {
      err('derived_formula_invalid', `${where} check.recomputed 不可解析：${e.message}`);
    }
  }

  if (hasReported) {
    try {
      if (computed) {
        const cmp = valuesMatch(computed.value, c.reported, {
          isPctScale: computed.isPctScale,
          exactOp: computed.exactOp,
        });
        if (!cmp.matches && (c.agrees === true || suspect.verdict === 'correct')) {
          err(
            'derived_mismatch',
            `${where} 成品报告值 ${JSON.stringify(c.reported)} 与脚本复算结果 ${computed.value} 不一致，不能判为 agrees/correct`,
          );
        } else if (cmp.matches && c.agrees === false) {
          err('derived_mismatch', `${where} 成品报告值与复算一致，但 check.agrees=false 自相矛盾`);
        }
      } else {
        parseScalar(c.reported);
      }
    } catch (e) {
      err('derived_formula_invalid', `${where} check.reported 不可解析：${e.message}`);
    }
  }

  if (c.agrees === false && !['confirmed', 'accepted_with_caveat'].includes(suspect.verdict)) {
    err('derived_mismatch', `${where} check.agrees=false，不能在未标为 confirmed/accepted_with_caveat 的情况下放行`);
  }
}
