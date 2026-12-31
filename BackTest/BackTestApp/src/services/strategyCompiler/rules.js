// Static rules for user strategy code. These are defence in depth: the
// sandbox (an isolate with no host objects, inside a microVM with no
// credentials or network) is the real boundary. Anything that can only be
// known at runtime, such as obj[someVariable], is left to the sandbox.

export const BANNED_NAMES = new Map([
  ['eval', 'Code cannot build or run other code.'],
  ['Function', 'Code cannot build or run other code.'],
  ['AsyncFunction', 'Code cannot build or run other code.'],
  ['GeneratorFunction', 'Code cannot build or run other code.'],
  ['WebAssembly', 'WebAssembly is not available to strategies.'],
  ['globalThis', 'Strategies have no global object. Use ctx for everything.'],
  ['global', 'Strategies have no global object. Use ctx for everything.'],
  ['window', 'Strategies have no global object. Use ctx for everything.'],
  ['self', 'Strategies have no global object. Use ctx for everything.'],
  ['process', 'Strategies cannot reach the server process.'],
  ['require', 'Only @moneymaker/strategy-sdk can be used, and the template already imports it.'],
  ['module', 'Only @moneymaker/strategy-sdk can be used, and the template already imports it.'],
  ['exports', 'Only @moneymaker/strategy-sdk can be used, and the template already imports it.'],
  ['Buffer', 'Buffer is not available to strategies.'],
  ['Reflect', 'Reflection is not available to strategies.'],
  ['Proxy', 'Proxies are not available to strategies.'],
  ['__proto__', 'Prototype access is not allowed.'],
  ['constructor', 'Prototype access is not allowed. Declaring a class constructor is fine.'],
  ['prototype', 'Prototype access is not allowed.'],
  ['__defineGetter__', 'Prototype access is not allowed.'],
  ['__defineSetter__', 'Prototype access is not allowed.'],
  ['__lookupGetter__', 'Prototype access is not allowed.'],
  ['__lookupSetter__', 'Prototype access is not allowed.'],
  ['Atomics', 'Shared memory is not available to strategies.'],
  ['SharedArrayBuffer', 'Shared memory is not available to strategies.'],
  ['WeakRef', 'Garbage collection timing would make backtests unrepeatable.'],
  ['FinalizationRegistry', 'Garbage collection timing would make backtests unrepeatable.'],
  ['setTimeout', 'Callbacks run to completion. Use onCandleClose or onTick to act later.'],
  ['setInterval', 'Callbacks run to completion. Use onCandleClose or onTick to act later.'],
  ['setImmediate', 'Callbacks run to completion. Use onCandleClose or onTick to act later.'],
  ['clearTimeout', 'Callbacks run to completion. Use onCandleClose or onTick to act later.'],
  ['clearInterval', 'Callbacks run to completion. Use onCandleClose or onTick to act later.'],
  ['queueMicrotask', 'Callbacks run to completion. Use onCandleClose or onTick to act later.'],
  ['Promise', 'Callbacks are synchronous. Orders go out after the callback returns.'],
  ['fetch', 'Strategies have no network access. Data comes in through the callbacks.'],
  ['XMLHttpRequest', 'Strategies have no network access. Data comes in through the callbacks.'],
  ['WebSocket', 'Strategies have no network access. Data comes in through the callbacks.'],
  ['Worker', 'Strategies cannot start threads.'],
]);

const MAX_FOLD_LENGTH = 256;

function diag(ts, sf, node, rule, message, hint) {
  const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  return { rule, message, hint, line: line + 1, column: character + 1 };
}

/** Fold an expression made only of string and number literals joined by +. */
export function foldConstant(ts, node) {
  if (ts.isParenthesizedExpression(node)) return foldConstant(ts, node.expression);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return String(Number(node.text));
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      const part = foldConstant(ts, span.expression);
      if (part === undefined) return undefined;
      out += part + span.literal.text;
      if (out.length > MAX_FOLD_LENGTH) return undefined;
    }
    return out;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = foldConstant(ts, node.left);
    if (left === undefined) return undefined;
    const right = foldConstant(ts, node.right);
    if (right === undefined) return undefined;
    const out = left + right;
    return out.length > MAX_FOLD_LENGTH ? undefined : out;
  }
  return undefined;
}

function hasModifier(ts, node, kind) {
  return Boolean(ts.canHaveModifiers?.(node) && ts.getModifiers(node)?.some((m) => m.kind === kind));
}

/**
 * Walk one region's syntax tree and return rule violations with lines
 * relative to that tree. `lineOffset` is subtracted to undo a wrapper.
 */
export function checkRules(ts, sf, { lineOffset = 0 } = {}) {
  const found = [];
  const add = (node, rule, message, hint) => {
    const d = diag(ts, sf, node, rule, message, hint);
    d.line -= lineOffset;
    found.push(d);
  };
  const bannedName = (node, name) => {
    add(node, 'banned-name', `"${name}" is not allowed in a strategy.`, BANNED_NAMES.get(name));
  };

  const visit = (node) => {
    switch (node.kind) {
      case ts.SyntaxKind.ImportDeclaration:
      case ts.SyntaxKind.ImportEqualsDeclaration:
        add(node, 'no-import', 'Only @moneymaker/strategy-sdk can be imported.', 'The template already imports the SDK. Remove this import.');
        return;
      case ts.SyntaxKind.ExportDeclaration:
      case ts.SyntaxKind.ExportAssignment:
        add(node, 'no-export', 'Exports are not allowed in an editable region.', 'The template exports the strategy. Remove "export".');
        return;
      case ts.SyntaxKind.WithStatement:
        add(node, 'banned-syntax', '"with" is not allowed.');
        break;
      case ts.SyntaxKind.DebuggerStatement:
        add(node, 'banned-syntax', '"debugger" is not allowed.');
        break;
      case ts.SyntaxKind.MetaProperty:
        add(node, 'banned-syntax', `"${node.getText(sf)}" is not allowed.`);
        break;
      case ts.SyntaxKind.AwaitExpression:
      case ts.SyntaxKind.YieldExpression:
        add(node, 'no-async', 'Callbacks are synchronous; await and yield are not allowed.', BANNED_NAMES.get('Promise'));
        break;
      default:
        break;
    }

    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      add(node, 'no-import', 'Dynamic import() is not allowed.', 'Only @moneymaker/strategy-sdk can be used, and the template already imports it.');
    }

    if (hasModifier(ts, node, ts.SyntaxKind.ExportKeyword)) {
      add(node, 'no-export', 'Exports are not allowed in an editable region.', 'The template exports the strategy. Remove "export".');
    }

    if ((ts.isFunctionLike(node)) && (hasModifier(ts, node, ts.SyntaxKind.AsyncKeyword) || node.asteriskToken)) {
      add(node, 'no-async', 'Async functions and generators are not allowed.', BANNED_NAMES.get('Promise'));
    }

    if (ts.isForOfStatement(node) && node.awaitModifier) {
      add(node, 'no-async', 'for await is not allowed.', BANNED_NAMES.get('Promise'));
    }

    if (ts.isIdentifier(node) && BANNED_NAMES.has(node.text)) {
      bannedName(node, node.text);
    } else if (ts.isIdentifier(node) && node.text.startsWith('__mm')) {
      add(node, 'banned-name', `Names starting with "__mm" are reserved for the platform.`, 'Rename it.');
    }

    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
        && node.parent && (ts.isPropertyAssignment(node.parent) || ts.isMethodDeclaration(node.parent)
          || ts.isPropertyDeclaration(node.parent)) && node.parent.name === node
        && BANNED_NAMES.has(node.text)) {
      bannedName(node, node.text);
    }

    if (ts.isComputedPropertyName(node) || ts.isElementAccessExpression(node)) {
      const arg = ts.isComputedPropertyName(node) ? node.expression : node.argumentExpression;
      const value = arg && foldConstant(ts, arg);
      if (value !== undefined && BANNED_NAMES.has(value)) bannedName(arg, value);
      if (value !== undefined && ts.isElementAccessExpression(node)) checkDeterminism(node.expression, value, node);
    }

    if (ts.isPropertyAccessExpression(node)) {
      checkDeterminism(node.expression, node.name.text, node);
    }

    if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && ts.isIdentifier(node.expression)
        && node.expression.text === 'Date' && (!node.arguments || node.arguments.length === 0)) {
      add(node, 'nondeterministic', 'Reading the clock is not allowed.', 'Use ctx.now (the event time). new Date(ctx.now) is fine.');
    }

    ts.forEachChild(node, visit);
  };

  function checkDeterminism(target, name, node) {
    if (!ts.isIdentifier(target)) return;
    if (target.text === 'Math' && name === 'random') {
      add(node, 'nondeterministic', 'Math.random is not allowed.', 'Backtests must give the same result every run.');
    }
    if (target.text === 'Date' && name === 'now') {
      add(node, 'nondeterministic', 'Reading the clock is not allowed.', 'Use ctx.now (the event time).');
    }
    if (target.text === 'performance') {
      add(node, 'nondeterministic', 'Timers are not available.', 'Use ctx.now (the event time).');
    }
  }

  visit(sf);
  return found;
}
