/**
 * 共享 JSON Schema 子集校验器（供 source-index 与 fact-audit 共同使用）。
 * 唯一实现，避免两套 validateNode 各自演化产生漂移。
 */
const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

// JSON Schema 的 integer 是 number 的子集；JS 里两者 typeof 都是 'number'，必须单独判
const typeMatches = (v, t) =>
  t === 'integer'
    ? typeof v === 'number' && Number.isInteger(v)
    : t === 'number'
      ? typeof v === 'number' && Number.isFinite(v)
      : typeOf(v) === t;

export function validateSchema(node, schema, onError, path = '$') {
  if (schema.const !== undefined && node !== schema.const) {
    onError('const', `${path} 必须是 ${JSON.stringify(schema.const)}`);
  }
  if (schema.enum && !schema.enum.includes(node)) {
    onError('enum', `${path} 取值 ${JSON.stringify(node)} 不在 ${JSON.stringify(schema.enum)}`);
  }
  const types = schema.type ? (Array.isArray(schema.type) ? schema.type : [schema.type]) : null;
  if (types && !types.some((t) => typeMatches(node, t))) {
    onError('type', `${path} 应为 ${types.join('|')}，实际是 ${typeOf(node)}`);
    return;
  }
  if (typeof node === 'string') {
    if (schema.minLength !== undefined && node.length < schema.minLength) {
      onError('minLength', `${path} 长度不足 ${schema.minLength}`);
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(node)) {
      onError('pattern', `${path} 不匹配 ${schema.pattern}`);
    }
  }
  if (typeof node === 'number' && schema.minimum !== undefined && node < schema.minimum) {
    onError('minimum', `${path} 小于 ${schema.minimum}`);
  }
  if (Array.isArray(node)) {
    if (schema.minItems !== undefined && node.length < schema.minItems) {
      onError('minItems', `${path} 至少 ${schema.minItems} 项`);
    }
    if (schema.items) {
      node.forEach((v, i) => validateSchema(v, schema.items, onError, `${path}[${i}]`));
    }
  }
  if (node && typeof node === 'object' && !Array.isArray(node)) {
    for (const r of schema.required || []) {
      if (!(r in node)) onError('required', `${path} 缺少必填字段 ${r}`);
    }
    const props = schema.properties || {};
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(node)) {
        if (!(k in props)) onError('additionalProperties', `${path} 出现未定义字段 ${k}`);
      }
    } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      for (const k of Object.keys(node)) {
        if (!(k in props)) validateSchema(node[k], schema.additionalProperties, onError, `${path}.${k}`);
      }
    }
    for (const [k, s] of Object.entries(props)) {
      if (k in node) validateSchema(node[k], s, onError, `${path}.${k}`);
    }
  }
}
