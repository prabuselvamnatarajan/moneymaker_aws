// Monaco is bundled with the app (no CDN), and loaded only with the Studio.
import * as monaco from 'monaco-editor';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import TsWorker from 'monaco-editor/languages/features/typescript/ts.worker?worker';

declare global {
  interface Window { MonacoEnvironment?: { getWorker(workerId: string, label: string): Worker } }
}

self.MonacoEnvironment = {
  getWorker(_id: string, label: string) {
    return label === 'typescript' || label === 'javascript' ? new TsWorker() : new EditorWorker();
  },
};

let sdkLib: monaco.IDisposable | null = null;

/** Strict TypeScript against the SDK only, like the server's check. */
export function configureTypeScript(sdkTypes: string) {
  const ts = monaco.typescript;
  ts.typescriptDefaults.setCompilerOptions({
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.NodeJs,
    strict: true,
    noEmit: true,
    lib: ['es2022'],
    allowNonTsExtensions: true,
  });
  ts.typescriptDefaults.setEagerModelSync(true);
  sdkLib?.dispose();
  const body = sdkTypes.replace(/^export declare /gm, 'export ');
  sdkLib = ts.typescriptDefaults.addExtraLib(`declare module '@moneymaker/strategy-sdk' {\n${body}\n}\n`, 'file:///sdk/moneymaker-strategy-sdk.d.ts');
}

monaco.editor.defineTheme('cobra', {
  base: 'vs-dark',
  inherit: true,
  rules: [],
  colors: {
    'editor.background': '#0f1115',
    'editorGutter.background': '#0f1115',
    'editor.lineHighlightBackground': '#15181e',
    'editorLineNumber.foreground': '#64748b',
  },
});

export { monaco };
