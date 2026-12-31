import React, { useEffect, useRef } from 'react';
import { monaco, configureTypeScript } from './monacoSetup';
import { composeSource, extractRegions, type LockedSpan, type TemplateInfo } from '../../utils/studioSource';
import type { Diagnostic } from './studioApi';

interface Props {
  template: TemplateInfo;
  /** Initial regions. Changing this prop reloads the editor (e.g. a revision restore). */
  regions: Record<string, string>;
  readOnly?: boolean;
  diagnostics?: Diagnostic[];
  /** 1-based line to reveal when it changes. */
  jumpToLine?: { line: number; nonce: number } | null;
  onChange?: (regions: Record<string, string>) => void;
  onLockedEdit?: () => void;
  onSave?: () => void;
}

const LOCK_DECORATION: monaco.editor.IModelDecorationOptions = {
  isWholeLine: false,
  className: 'studio-locked',
  inlineClassName: 'studio-locked-text',
  stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
  hoverMessage: { value: 'Locked by the platform. Edit only the unshaded blocks.' },
  linesDecorationsClassName: 'studio-locked-gutter',
};

/**
 * One TypeScript file with locked template text. Any edit that touches a
 * locked block is undone straight away; the server rebuilds the file from
 * the editable blocks anyway, so this is a convenience, not the safeguard.
 */
export default function CodeEditor({ template, regions, readOnly = false, diagnostics = [], jumpToLine, onChange, onLockedEdit, onSave }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const decorations = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  const callbacks = useRef({ onChange, onLockedEdit, onSave });
  callbacks.current = { onChange, onLockedEdit, onSave };

  useEffect(() => {
    if (!host.current) return undefined;
    configureTypeScript(template.sdk_types);
    const { text, locked } = composeSource(template, regions);
    const uri = monaco.Uri.parse(`file:///strategy-${Math.random().toString(36).slice(2)}.ts`);
    const model = monaco.editor.createModel(text, 'typescript', uri);
    model.setEOL(monaco.editor.EndOfLineSequence.LF);
    const editor = monaco.editor.create(host.current, {
      model,
      theme: 'cobra',
      readOnly,
      automaticLayout: true,
      minimap: { enabled: false },
      fontFamily: 'JetBrains Mono, ui-monospace, monospace',
      fontSize: 13,
      tabSize: 2,
      scrollBeyondLastLine: false,
      glyphMargin: false,
      lineDecorationsWidth: 14,
      ariaLabel: 'Strategy code editor. Shaded blocks are locked by the platform; edit the code between them.',
      accessibilitySupport: 'auto',
    });
    editorRef.current = editor;
    const toRange = (s: LockedSpan) => {
      const a = model.getPositionAt(s.start);
      const b = model.getPositionAt(s.end);
      return new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column);
    };
    decorations.current = editor.createDecorationsCollection(locked.map((s) => ({ range: toRange(s), options: LOCK_DECORATION })));

    const spans = (): LockedSpan[] => (decorations.current?.getRanges() || []).map((r) => ({
      start: model.getOffsetAt(r.getStartPosition()),
      end: model.getOffsetAt(r.getEndPosition()),
    }));

    let reverting = false;
    const sub = model.onDidChangeContent(() => {
      if (reverting) return;
      const next = extractRegions(model.getValue(), template, spans());
      if (!next) {
        reverting = true;
        model.undo();
        reverting = false;
        callbacks.current.onLockedEdit?.();
        return;
      }
      callbacks.current.onChange?.(next);
    });
    // Refuse typing while the cursor sits inside a locked block.
    const NAV = new Set([
      monaco.KeyCode.LeftArrow, monaco.KeyCode.RightArrow, monaco.KeyCode.UpArrow, monaco.KeyCode.DownArrow,
      monaco.KeyCode.Home, monaco.KeyCode.End, monaco.KeyCode.PageUp, monaco.KeyCode.PageDown,
      monaco.KeyCode.Escape, monaco.KeyCode.Tab, monaco.KeyCode.Shift, monaco.KeyCode.Ctrl, monaco.KeyCode.Alt, monaco.KeyCode.Meta,
      monaco.KeyCode.F1, monaco.KeyCode.F8,
    ]);
    const keySub = editor.onKeyDown((e) => {
      if (NAV.has(e.keyCode) || ((e.ctrlKey || e.metaKey) && e.keyCode !== monaco.KeyCode.KeyV && e.keyCode !== monaco.KeyCode.KeyX)) return;
      const current = spans();
      const inside = (editor.getSelections() || []).some((sel) => {
        const a = model.getOffsetAt(sel.getStartPosition());
        const b = model.getOffsetAt(sel.getEndPosition());
        return current.some((sp) => (a > sp.start && a < sp.end) || (b > sp.start && b < sp.end) || (a <= sp.start && b >= sp.end && sp.end > sp.start && b > a));
      });
      if (inside) {
        e.preventDefault();
        e.stopPropagation();
        callbacks.current.onLockedEdit?.();
      }
    });
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => callbacks.current.onSave?.());

    return () => {
      sub.dispose();
      keySub.dispose();
      editor.dispose();
      model.dispose();
      editorRef.current = null;
    };
    // Recreate only when the template or the loaded regions object changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [template, regions, readOnly]);

  // Server diagnostics as markers on the full-file line the server reports.
  useEffect(() => {
    const model = editorRef.current?.getModel();
    if (!model) return;
    const markers = diagnostics
      .filter((d) => d.sourceLine)
      .map((d) => ({
        severity: monaco.MarkerSeverity.Error,
        message: d.hint ? `${d.message}\n${d.hint}` : d.message,
        source: d.rule,
        startLineNumber: d.sourceLine!,
        startColumn: d.column || 1,
        endLineNumber: d.sourceLine!,
        endColumn: model.getLineMaxColumn(Math.min(d.sourceLine!, model.getLineCount())),
      }));
    monaco.editor.setModelMarkers(model, 'server', markers);
  }, [diagnostics]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !jumpToLine) return;
    editor.revealLineInCenter(jumpToLine.line);
    editor.setPosition({ lineNumber: jumpToLine.line, column: 1 });
    editor.focus();
  }, [jumpToLine]);

  return <div ref={host} className="h-full w-full" data-testid="studio-editor" />;
}
