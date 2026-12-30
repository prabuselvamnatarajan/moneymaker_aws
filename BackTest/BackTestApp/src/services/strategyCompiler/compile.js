// Compile and validate a strategy from its editable regions. Pure and
// synchronous: it parses and type-checks but never runs user code. It runs
// inside a worker thread (see index.js) so a slow compile can be killed.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { checkRules } from './rules.js';
import { checkRequirements, readLiteral } from './requirements.js';

const MAX_ERRORS = 50;
const SDK_MODULE = '@moneymaker/strategy-sdk';
const SDK_ROOT = `/node_modules/${SDK_MODULE}`;
const ENTRY = '/strategy.ts';

const WRAPPERS = {
  module: { before: '', after: '', lines: 0 },
  object: { before: 'const __requirements = {\n', after: '\n};\n', lines: 1 },
  body: { before: 'function __hook() {\n', after: '\n}\n', lines: 1 },
};

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

export function compilerOptions(ts) {
  return {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.es2022.d.ts'],
    types: [],
    strict: true,
    noImplicitReturns: true,
    noFallthroughCasesInSwitch: true,
    verbatimModuleSyntax: true,
    isolatedModules: true,
    skipLibCheck: true,
    allowJs: false,
    resolveJsonModule: false,
    sourceMap: false,
    declaration: false,
    removeComments: false,
    newLine: ts.NewLineKind.LineFeed,
    noEmitOnError: true,
  };
}

/**
 * Build a compiler that keeps parsed library files between calls. The host
 * serves only the strategy, the SDK types and TypeScript's own lib files:
 * nothing else on disk can be read.
 */
export function createCompiler(ts, { sdkDts, sdkVersion, template }) {
  const { REGIONS, TEMPLATE_VERSION, buildSource, checkRegions } = template;
  const libDir = path.dirname(ts.getDefaultLibFilePath(compilerOptions(ts)));
  const libCache = new Map();
  const sdkFile = `${SDK_ROOT}/index.d.ts`;
  const sdkPackage = JSON.stringify({ name: SDK_MODULE, version: sdkVersion, types: 'index.d.ts' });
  const sdkSource = ts.createSourceFile(sdkFile, sdkDts, ts.ScriptTarget.ES2022, true);
  const dirs = new Set(['/', '/node_modules', '/node_modules/@moneymaker', SDK_ROOT]);

  const libPath = (fileName) => {
    const base = path.basename(fileName);
    if (path.dirname(fileName) !== libDir || !/^lib\.[a-z0-9.]+\.d\.ts$/.test(base)) return null;
    return fileName;
  };

  function host(entrySource, outputs) {
    return {
      getSourceFile(fileName, languageVersion) {
        if (fileName === ENTRY) return entrySource;
        if (fileName === sdkFile) return sdkSource;
        const lib = libPath(fileName);
        if (!lib) return undefined;
        if (!libCache.has(lib)) libCache.set(lib, ts.createSourceFile(lib, readFileSync(lib, 'utf8'), languageVersion, false));
        return libCache.get(lib);
      },
      fileExists: (f) => f === ENTRY || f === sdkFile || f === `${SDK_ROOT}/package.json` || Boolean(libPath(f)),
      readFile: (f) => (f === `${SDK_ROOT}/package.json` ? sdkPackage : undefined),
      directoryExists: (d) => dirs.has(d.replace(/\/$/, '') || '/'),
      getDirectories: () => [],
      realpath: (f) => f,
      getDefaultLibFileName: (o) => path.join(libDir, ts.getDefaultLibFileName(o)),
      getDefaultLibLocation: () => libDir,
      writeFile: (name, text) => { outputs.set(name, text); },
      getCurrentDirectory: () => '/',
      getCanonicalFileName: (f) => f,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
    };
  }

  return function compile({ regions: input, limits }) {
    const errors = [];
    const push = (e) => { if (errors.length < MAX_ERRORS) errors.push(e); };
    const fail = (extra = {}) => ({ ok: false, errors, sdk_version: sdkVersion, template_version: TEMPLATE_VERSION, ...extra });

    const shape = checkRegions(input);
    if (shape.error) {
      push({ region: null, rule: 'regions', message: shape.error });
      return fail();
    }
    const { regions } = shape;

    const size = Object.values(regions).reduce((n, r) => n + Buffer.byteLength(r, 'utf8'), 0);
    if (size > limits.max_source_kb * 1024) {
      push({ region: null, rule: 'size', message: `Source is ${Math.ceil(size / 1024)} KB; the limit is ${limits.max_source_kb} KB.` });
      return fail();
    }

    const { source, spans } = buildSource(regions);
    const spanOf = Object.fromEntries(spans.map((s) => [s.id, s]));
    const toSource = (region, line, column) => ({ region, line, column, sourceLine: spanOf[region].startLine + line - 1 });

    // 1. Each region must parse on its own and stay inside its slot.
    const parsed = {};
    for (const { id, kind } of REGIONS) {
      const w = WRAPPERS[kind];
      const text = w.before + regions[id] + w.after;
      const sf = ts.createSourceFile(`/${id}.ts`, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
      parsed[id] = sf;
      const syntax = sf.parseDiagnostics || [];
      for (const d of syntax) {
        const { line, character } = sf.getLineAndCharacterOfPosition(d.start ?? 0);
        const regionLine = Math.max(1, Math.min(line + 1 - w.lines, regions[id].split('\n').length));
        push({ ...toSource(id, regionLine, character + 1), rule: 'syntax', message: ts.flattenDiagnosticMessageText(d.messageText, '\n') });
      }
      if (syntax.length) continue;
      const escaped = kind === 'module'
        ? false
        : sf.statements.length !== 1
          || (kind === 'object' && !(ts.isVariableStatement(sf.statements[0])
            && ts.isObjectLiteralExpression(sf.statements[0].declarationList.declarations[0]?.initializer)))
          || (kind === 'body' && !ts.isFunctionDeclaration(sf.statements[0]));
      if (escaped) {
        push({ ...toSource(id, 1, 1), rule: 'region-escape', message: `Code in ${id} reaches outside its editable block.`, hint: 'Check for an extra closing brace } or bracket.' });
      }
    }
    if (errors.length) return fail();

    // 2. Static safety rules.
    for (const { id, kind } of REGIONS) {
      for (const d of checkRules(ts, parsed[id], { lineOffset: WRAPPERS[kind].lines })) {
        push({ ...toSource(id, d.line, d.column), rule: d.rule, message: d.message, hint: d.hint });
      }
    }
    if (errors.length) return fail();

    // 3. Requirements: literal values within platform limits.
    const reqNode = parsed.requirements.statements[0].declarationList.declarations[0].initializer;
    const lit = readLiteral(ts, reqNode);
    let requirements = null;
    if (lit.error) {
      const { line, character } = parsed.requirements.getLineAndCharacterOfPosition(lit.error.node.getStart(parsed.requirements));
      push({ ...toSource('requirements', Math.max(1, line), character + 1), rule: 'requirements', message: lit.error.message, hint: 'Write values directly, for example timeframes: [\'5m\', \'15m\'].' });
    } else {
      const checked = checkRequirements(lit.value, limits);
      for (const e of checked.errors) push({ ...toSource('requirements', 1, 1), rule: 'requirements', message: e.message, path: e.path });
      requirements = checked.requirements;
    }

    // 4. Type-check the whole file against the SDK.
    const entry = ts.createSourceFile(ENTRY, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const outputs = new Map();
    const program = ts.createProgram({ rootNames: [ENTRY], options: compilerOptions(ts), host: host(entry, outputs) });
    const diagnostics = [
      ...program.getOptionsDiagnostics(),
      ...program.getGlobalDiagnostics(),
      ...program.getSyntacticDiagnostics(entry),
      ...program.getSemanticDiagnostics(entry),
    ];
    for (const d of diagnostics) {
      const message = ts.flattenDiagnosticMessageText(d.messageText, '\n');
      if (d.file !== entry || d.start === undefined) {
        push({ region: null, rule: 'internal', message: `Compiler setup problem: ${message}` });
        continue;
      }
      const span = spans.find((s) => d.start >= s.start && d.start <= s.end);
      const { line, character } = entry.getLineAndCharacterOfPosition(d.start);
      if (!span) {
        push({ region: null, sourceLine: line + 1, column: character + 1, rule: 'type', code: d.code, message });
        continue;
      }
      push({ region: span.id, line: line + 1 - span.startLine + 1, column: character + 1, sourceLine: line + 1, rule: 'type', code: d.code, message, hint: typeHint(d.code) });
    }
    if (errors.length) return fail({ requirements });

    // 5. Emit plain JavaScript for the sandbox.
    const emitted = program.emit(entry);
    const js = outputs.get('/strategy.js');
    if (emitted.emitSkipped || !js) {
      push({ region: null, rule: 'internal', message: 'The compiler produced no output.' });
      return fail({ requirements });
    }

    return {
      ok: true,
      errors: [],
      requirements,
      source_hash: sha256(source),
      compiled_js: js,
      compiled_hash: sha256(js),
      sdk_version: sdkVersion,
      template_version: TEMPLATE_VERSION,
    };
  };
}

function typeHint(code) {
  switch (code) {
    case 2304: return 'Only JavaScript built-ins, your helpers and the SDK are available.';
    case 2307: return 'Only @moneymaker/strategy-sdk can be imported.';
    case 2322: case 2345: return 'Check the value against the SDK types (hover for details in the editor).';
    case 2366: case 7030: return 'Every path in this function must return a value.';
    default: return undefined;
  }
}
