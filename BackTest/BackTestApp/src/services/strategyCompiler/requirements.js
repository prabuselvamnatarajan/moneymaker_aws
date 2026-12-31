// Turn the requirements region into plain data and check it against the
// platform limits. The region must be literal values only, so what the
// platform plans for (feeds, warm-up, params) is known without running code.

export const SUPPORTED_TIMEFRAMES = Object.freeze(['1m', '3m', '5m', '15m', '30m', '1h', '1d']);
const KEYS = ['timeframes', 'warmup', 'ticks', 'symbols', 'params'];
const PARAM_NAME = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const MAX_PARAMS = 20;
const MAX_ENUM_VALUES = 20;

class LiteralError extends Error {
  constructor(node, message) {
    super(message);
    this.node = node;
  }
}

function literal(ts, node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) {
    return -Number(node.operand.text);
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.map((el) => {
      if (ts.isSpreadElement(el) || ts.isOmittedExpression(el)) throw new LiteralError(el, 'Spread and holes are not allowed in requirements.');
      return literal(ts, el);
    });
  }
  if (ts.isObjectLiteralExpression(node)) {
    const out = Object.create(null);
    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop)) throw new LiteralError(prop, 'Requirements can only hold "key: value" entries.');
      let key;
      if (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) || ts.isNumericLiteral(prop.name)) key = prop.name.text;
      else throw new LiteralError(prop.name, 'Computed keys are not allowed in requirements.');
      if (Object.prototype.hasOwnProperty.call(out, key)) throw new LiteralError(prop.name, `"${key}" is set twice.`);
      out[key] = literal(ts, prop.initializer);
    }
    return out;
  }
  throw new LiteralError(node, 'Requirements must be literal values (text, numbers, true/false, lists and objects).');
}

/** Read the object literal; returns { value } or { error: {node, message} }. */
export function readLiteral(ts, objectNode) {
  try {
    return { value: literal(ts, objectNode) };
  } catch (err) {
    if (err instanceof LiteralError) return { error: { node: err.node, message: err.message } };
    throw err;
  }
}

const isInt = (v) => Number.isInteger(v);
const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Check requirements against limits. Returns { requirements, errors } where
 * requirements has every default filled in.
 */
export function checkRequirements(raw, limits) {
  const errors = [];
  const err = (path, message) => errors.push({ path, message });
  if (!plain(raw)) return { requirements: null, errors: [{ path: '', message: 'Requirements must be an object.' }] };

  for (const key of Object.keys(raw)) {
    if (!KEYS.includes(key)) err(key, `Unknown requirement "${key}". Allowed: ${KEYS.join(', ')}.`);
  }

  const timeframes = raw.timeframes;
  if (!Array.isArray(timeframes) || timeframes.length === 0) {
    err('timeframes', 'List at least one timeframe, for example timeframes: [\'5m\'].');
  } else {
    if (timeframes.length > limits.max_timeframes) err('timeframes', `At most ${limits.max_timeframes} timeframes are allowed.`);
    const seen = new Set();
    for (const tf of timeframes) {
      if (!SUPPORTED_TIMEFRAMES.includes(tf)) err('timeframes', `"${tf}" is not a supported timeframe. Use one of ${SUPPORTED_TIMEFRAMES.join(', ')}.`);
      if (seen.has(tf)) err('timeframes', `"${tf}" is listed twice.`);
      seen.add(tf);
    }
  }
  const tfs = Array.isArray(timeframes) ? timeframes.filter((t) => SUPPORTED_TIMEFRAMES.includes(t)) : [];

  const warmup = {};
  for (const tf of tfs) warmup[tf] = 0;
  if (raw.warmup !== undefined) {
    if (!plain(raw.warmup)) err('warmup', 'warmup must be an object such as { \'5m\': 100 }.');
    else {
      for (const [tf, n] of Object.entries(raw.warmup)) {
        if (!tfs.includes(tf)) err(`warmup.${tf}`, `warmup lists "${tf}", which is not in timeframes.`);
        else if (!isInt(n) || n < 0 || n > limits.max_warmup_candles) err(`warmup.${tf}`, `warmup for ${tf} must be a whole number from 0 to ${limits.max_warmup_candles}.`);
        else warmup[tf] = n;
      }
    }
  }

  let ticks = false;
  if (raw.ticks !== undefined) {
    if (typeof raw.ticks !== 'boolean') err('ticks', 'ticks must be true or false.');
    else ticks = raw.ticks;
  }

  let symbols = { min: 1, max: 1 };
  if (raw.symbols !== undefined) {
    const s = raw.symbols;
    const keysOk = plain(s) && Object.keys(s).every((k) => k === 'min' || k === 'max');
    if (!keysOk || !isInt(s.min) || !isInt(s.max) || s.min < 1 || s.max < s.min) {
      err('symbols', 'symbols must be { min, max } with whole numbers and 1 ≤ min ≤ max.');
    } else if (s.max > limits.max_symbols) {
      err('symbols', `A deployment can watch at most ${limits.max_symbols} symbols.`);
    } else symbols = { min: s.min, max: s.max };
  }

  const params = {};
  if (raw.params !== undefined) {
    if (!plain(raw.params)) err('params', 'params must be an object of parameter definitions.');
    else {
      const entries = Object.entries(raw.params);
      if (entries.length > MAX_PARAMS) err('params', `At most ${MAX_PARAMS} params are allowed.`);
      for (const [name, spec] of entries) {
        const p = `params.${name}`;
        if (!PARAM_NAME.test(name)) { err(p, 'Param names start with a letter and use letters, digits and _ (up to 32).'); continue; }
        const checked = checkParam(spec);
        if (checked.error) err(p, checked.error);
        else params[name] = checked.spec;
      }
    }
  }

  return { requirements: errors.length ? null : { timeframes: tfs, warmup, ticks, symbols, params }, errors };
}

function checkParam(spec) {
  if (!plain(spec)) return { error: 'Each param needs { type, default, ... }.' };
  const label = spec.label;
  if (label !== undefined && (typeof label !== 'string' || label.length > 60)) return { error: 'label must be text up to 60 characters.' };
  const base = label === undefined ? {} : { label };
  const allowed = (keys) => Object.keys(spec).every((k) => keys.includes(k));
  switch (spec.type) {
    case 'integer':
    case 'number': {
      if (!allowed(['type', 'default', 'min', 'max', 'label'])) return { error: 'Number params take type, default, min, max and label.' };
      const num = spec.type === 'integer' ? isInt : Number.isFinite;
      if (!num(spec.default)) return { error: `default must be ${spec.type === 'integer' ? 'a whole number' : 'a number'}.` };
      if (spec.min !== undefined && !num(spec.min)) return { error: 'min must be a number of the same type.' };
      if (spec.max !== undefined && !num(spec.max)) return { error: 'max must be a number of the same type.' };
      if (spec.min !== undefined && spec.max !== undefined && spec.min > spec.max) return { error: 'min is above max.' };
      if ((spec.min !== undefined && spec.default < spec.min) || (spec.max !== undefined && spec.default > spec.max)) {
        return { error: 'default is outside min and max.' };
      }
      const out = { type: spec.type, default: spec.default, ...base };
      if (spec.min !== undefined) out.min = spec.min;
      if (spec.max !== undefined) out.max = spec.max;
      return { spec: out };
    }
    case 'boolean':
      if (!allowed(['type', 'default', 'label'])) return { error: 'Boolean params take type, default and label.' };
      if (typeof spec.default !== 'boolean') return { error: 'default must be true or false.' };
      return { spec: { type: 'boolean', default: spec.default, ...base } };
    case 'enum': {
      if (!allowed(['type', 'values', 'default', 'label'])) return { error: 'Enum params take type, values, default and label.' };
      const v = spec.values;
      if (!Array.isArray(v) || v.length === 0 || v.length > MAX_ENUM_VALUES
          || !v.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 40)
          || new Set(v).size !== v.length) {
        return { error: `values must be 1 to ${MAX_ENUM_VALUES} different texts of up to 40 characters.` };
      }
      if (!v.includes(spec.default)) return { error: 'default must be one of values.' };
      return { spec: { type: 'enum', values: [...v], default: spec.default, ...base } };
    }
    default:
      return { error: 'type must be integer, number, boolean or enum.' };
  }
}
