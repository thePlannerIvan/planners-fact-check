/**
 * 安全的衍生算式确定性复算器（零 eval / 零 new Function）。
 *
 * 支持：
 *   - op: ratio | pct | growth | diff | sum | product（统一到无量纲数学值尺度）
 *   - formula: 仅含数字、百分号、四则运算符、右结合幂运算 ^ 与括号的安全递归下降表达式
 *   - 自动按 reported 末位精度执行真半 ULP 舍入与前导位下限（|computed| >= 10^(-d)）校验，严禁自定义 tolerance
 */
import { isBlank } from './json-hash.mjs';

const VALID_DERIVED_OPS = new Set(['ratio', 'pct', 'growth', 'diff', 'sum', 'product']);
const EXACT_TOL = 1e-9;
const MAX_PARSE_DEPTH = 64;

export function parseScalar(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw new Error(`非法数字：${raw}`);
    const s = String(raw);
    const dot = s.indexOf('.');
    const exp = s.indexOf('e');
    const decimals = (dot >= 0 && exp < 0) ? s.length - dot - 1 : 0;
    return { rawNum: raw, decimalValue: raw, isPercent: false, decimals };
  }
  if (typeof raw !== 'string') throw new Error(`无法解析为数字：${JSON.stringify(raw)}`);
  let s = raw.trim().replace(/,/g, '').replace(/^−/, '-');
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
    if ('+-*/^()'.includes(ch)) {
      tokens.push({ type: ch, value: ch });
      i += 1;
      continue;
    }
    if (/\d/.test(ch) || (ch === '.' && /\d/.test(expr[i + 1] || ''))) {
      let j = i;
      while (j < expr.length && /[\d.,]/.test(expr[j])) j += 1;
      const rawNum = expr.slice(i, j).replace(/,/g, '');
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

  function assertFinite(val, context) {
    if (!Number.isFinite(val)) {
      throw new Error(`公式${context}结果非有限数或为复数`);
    }
    return val;
  }

  function parseExpr(depth) {
    if (depth > MAX_PARSE_DEPTH) throw new Error('公式嵌套过深');
    let left = parseTerm(depth + 1);
    while (peek() && (peek().type === '+' || peek().type === '-')) {
      const op = consume().type;
      const right = parseTerm(depth + 1);
      left = assertFinite(op === '+' ? left + right : left - right, '加减运算');
    }
    return left;
  }

  function parseTerm(depth) {
    if (depth > MAX_PARSE_DEPTH) throw new Error('公式嵌套过深');
    let left = parseUnary(depth + 1);
    while (peek() && (peek().type === '*' || peek().type === '/')) {
      const op = consume().type;
      const right = parseUnary(depth + 1);
      if (op === '/') {
        if (right === 0) throw new Error('公式出现除以 0');
        left = assertFinite(left / right, '除法运算');
      } else {
        left = assertFinite(left * right, '乘法运算');
      }
    }
    return left;
  }

  function parseUnary(depth) {
    if (depth > MAX_PARSE_DEPTH) throw new Error('公式嵌套过深');
    const tok = peek();
    if (!tok) throw new Error('公式意外结束');
    if (tok.type === '+' || tok.type === '-') {
      consume();
      const val = parseUnary(depth + 1);
      return tok.type === '-' ? -val : val;
    }
    return parsePower(depth + 1);
  }

  function parsePower(depth) {
    if (depth > MAX_PARSE_DEPTH) throw new Error('公式嵌套过深');
    const left = parsePrimary(depth + 1);
    if (peek() && peek().type === '^') {
      consume();
      const right = parseUnary(depth + 1);
      return assertFinite(left ** right, '幂运算');
    }
    return left;
  }

  function parsePrimary(depth) {
    if (depth > MAX_PARSE_DEPTH) throw new Error('公式嵌套过深');
    const tok = peek();
    if (!tok) throw new Error('公式意外结束');
    if (tok.type === '(') {
      consume();
      const val = parseExpr(depth + 1);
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

  const result = parseExpr(0);
  if (pos < tokens.length) {
    throw new Error(`公式尾部存在多余符号：${tokens[pos].value}`);
  }
  return assertFinite(result, '计算');
}

function valuesMatch(computed, targetRaw, { isPctOp, exactOp }) {
  const parsed = parseScalar(targetRaw);
  const treatAsPercentPoints = parsed.isPercent || isPctOp;
  const targetVal = treatAsPercentPoints ? parsed.rawNum / 100 : parsed.decimalValue;
  const effDecimals = treatAsPercentPoints ? parsed.decimals + 2 : parsed.decimals;

  const diff = Math.abs(computed - targetVal);
  const exactTol = Math.max(EXACT_TOL, Math.max(Math.abs(computed), Math.abs(targetVal)) * 1e-12);
  if (exactOp) {
    return { matches: diff <= exactTol, computed, targetNum: targetVal, tol: exactTol };
  }
  if ((computed > 0 && targetVal < 0) || (computed < 0 && targetVal > 0)) {
    return { matches: false, computed, targetNum: targetVal, tol: 0 };
  }
  if (diff <= exactTol) {
    return { matches: true, computed, targetNum: targetVal, tol: exactTol };
  }

  const ulp = 10 ** (-effDecimals);
  const eps = Math.min(1e-12, ulp * 1e-6);
  // 前导位下限：防止 0.5→1 或 0.5%→1% 等亚单位失真借半 ULP 蒙混过关
  if (Math.abs(computed) < ulp - eps) {
    return { matches: false, computed, targetNum: targetVal, tol: 0 };
  }
  const halfUlp = 0.5 * ulp + eps;
  return {
    matches: diff <= halfUlp,
    computed,
    targetNum: targetVal,
    tol: halfUlp,
  };
}

function computeStructured(check) {
  const op = check.op ?? null;
  if (!isBlank(check.formula)) {
    return { value: evalSafeFormula(check.formula), isPctOp: false, exactOp: false };
  }
  if (op !== null && !VALID_DERIVED_OPS.has(op)) {
    throw new Error(`不支持的算子 op：${JSON.stringify(op)}`);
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
    if (!Number.isFinite(value)) throw new Error('计算结果非有限数');
    return { value, isPctOp: false, exactOp: true };
  }

  if (op === 'diff') {
    const pair = hasValues && check.values.length === 2
      ? check.values.map((v) => parseScalar(v).decimalValue)
      : hasNumDen
        ? [parseScalar(check.numerator).decimalValue, parseScalar(check.denominator).decimalValue]
        : null;
    if (!pair) return null;
    const value = pair[0] - pair[1];
    if (!Number.isFinite(value)) throw new Error('计算结果非有限数');
    return { value, isPctOp: false, exactOp: true };
  }

  if (!hasNumDen && !(hasValues && check.values.length === 2)) return null;
  const [a, b] = hasNumDen
    ? [parseScalar(check.numerator).decimalValue, parseScalar(check.denominator).decimalValue]
    : [parseScalar(check.values[0]).decimalValue, parseScalar(check.values[1]).decimalValue];

  if (b === 0) throw new Error('分母不能为 0');
  if (op === 'pct') {
    const value = a / b;
    if (!Number.isFinite(value)) throw new Error('计算结果非有限数');
    return { value, isPctOp: true, exactOp: false };
  }
  if (op === 'growth') {
    const value = (a - b) / b;
    if (!Number.isFinite(value)) throw new Error('计算结果非有限数');
    return { value, isPctOp: true, exactOp: false };
  }
  // ratio 或缺省 op（兼容 numerator/denominator 写法）
  const value = a / b;
  if (!Number.isFinite(value)) throw new Error('计算结果非有限数');
  return { value, isPctOp: false, exactOp: false };
}

export function verifyDerivedCheck(item, where, { strictCheckRequired = true, mode = 'orphan', err, warn } = {}) {
  const c = item?.check;
  if (!c) {
    if (mode === 'finding') {
      if (item?.kind === 'miscalc') {
        warn('miscalc_without_check', `${where} 标为 miscalc 但未附 check 算式`);
      }
      return null;
    }
    (strictCheckRequired ? err : warn)('derived_without_check', `${where} 归类为 derived，但缺少可复算的 check 算式`);
    return null;
  }

  if (Object.prototype.hasOwnProperty.call(c, 'tolerance') && c.tolerance !== undefined) {
    err('derived_tolerance_forbidden', `${where} 不允许在 check 中自定义 tolerance（容差由脚本按末位显示精度与前导位下限自动判定）`);
  }

  const hasReported = c.reported !== undefined && c.reported !== null && !(typeof c.reported === 'string' && isBlank(c.reported));
  if (!hasReported) {
    err('derived_reported_required', `${where} check 必须提供可解析的 reported`);
  }

  let computed = null;
  try {
    computed = computeStructured(c);
  } catch (e) {
    err('derived_formula_invalid', `${where} check 算式无效或不可计算：${e.message}`);
    return null;
  }

  if (!computed) {
    if (strictCheckRequired || mode === 'finding') {
      err('derived_check_incomplete', `${where} check 缺少可复算的 formula 或 op/操作数参数`);
    }
    return null;
  }

  if (!hasReported) return { computed, matches: false };

  let cmp;
  try {
    cmp = valuesMatch(computed.value, c.reported, {
      isPctOp: computed.isPctOp,
      exactOp: computed.exactOp,
    });
  } catch (e) {
    err('derived_formula_invalid', `${where} check.reported 不可解析：${e.message}`);
    return null;
  }

  if (mode === 'finding') {
    if (item?.kind === 'miscalc' && item?.verdict === 'confirmed' && cmp.matches) {
      warn(
        'derived_miscalc_actually_matches',
        `${where} 标为 miscalc/confirmed，但成品报告值 ${JSON.stringify(c.reported)} 与脚本复算结果 ${computed.value} 一致，请核实是否为误报`,
      );
    }
    return { computed, ...cmp };
  }

  if (!cmp.matches) {
    err(
      'derived_mismatch',
      `${where} 成品报告值 ${JSON.stringify(c.reported)} 与脚本复算结果 ${computed.value} 不一致`,
    );
  }
  return { computed, ...cmp };
}
