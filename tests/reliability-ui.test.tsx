// @vitest-environment jsdom
import { describe, expect, it, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Timeline } from '../web/src/components/Timeline.js';
import { RunHeader } from '../web/src/components/RunHeader.js';
import type { TimelineSpan, TraceRun } from '../web/src/types.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as any).ResizeObserver = class {
  cb: (e: unknown[]) => void;
  constructor(cb: (e: unknown[]) => void) {
    this.cb = cb;
  }
  observe(el: HTMLElement) {
    setTimeout(() => this.cb([{ target: el }]), 0);
  }
  unobserve() {}
  disconnect() {}
};

describe('UI reliability: Timeline track hit-testing and safe PR links', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    container?.remove();
    container = null;
  });

  it('selects the span on the exact clicked track when model and bash spans overlap in time', async () => {
    const selected: string[] = [];
    const spans: TimelineSpan[] = [
      { id: 's-model', eventId: 'e-model', track: 'model', startMs: 0, endMs: 10000, label: 'Request 1', spanKind: 'request' },
      { id: 's-bash', eventId: 'e-bash', track: 'bash', startMs: 2000, endMs: 4000, label: 'Bash ls', spanKind: 'tool' },
    ];
    container = document.createElement('div');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 860 });
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        React.createElement(Timeline, {
          spans,
          onSelect: (id: string) => selected.push(id),
          matchEventIds: new Set<string>(),
          activeMatchId: null,
        }),
      );
    });

    const canvas = container.querySelector('canvas')!;
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 860, height: 60, right: 860, bottom: 60, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

    // X at 3000ms (inside BOTH model [0..10000] and bash [2000..4000]):
    // LABEL_W=60, plotW=800 → x = 60 + 0.3 * 800 = 300
    // Track 0 (model): y ∈ [18..34] → center y=25
    // Track 1 (bash):  y ∈ [37..53] → center y=44
    const clickAt = async (x: number, y: number) => {
      await act(async () => {
        canvas.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: x, clientY: y }));
        canvas.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: x, clientY: y }));
      });
    };

    await clickAt(300, 25); // Model lane → must select e-model, NOT e-bash!
    await clickAt(300, 44); // Bash lane → must select e-bash!
    await clickAt(300, 5); // Axis area above tracks → must select nothing!
    expect(selected).toEqual(['e-model', 'e-bash']);
  });

  it('only renders HTTP(S) PR links in RunHeader', async () => {
    const run: TraceRun = {
      id: 'claude-code:s1:abc',
      provider: 'claude-code',
      title: 'Test run',
      project: 'proj',
      models: ['claude'],
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0, modelRequests: 0 },
      stats: {
        events: 1, userMessages: 1, syntheticMessages: 0, assistantMessages: 0, reasoning: 0,
        toolCalls: 0, toolResults: 0, errors: 0, compactions: 0, fileChanges: 0, requests: 0,
        filesChanged: 0, commandsRun: 0, byKind: {}, byTool: {}, byToolCategory: {},
        modelTimeMs: 0, toolTimeMs: 0, agents: 1,
      },
      filePath: '/tmp/x.jsonl',
      fileName: 'x.jsonl',
      fileSizeBytes: 10,
      mtimeMs: Date.now(),
      live: false,
      parserVersion: 4,
      warnings: [],
      prLinks: [
        { label: 'PR #1', url: 'javascript:alert(1)' },
        { label: 'PR #2', url: 'https://github.com/org/repo/pull/2' },
      ],
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        React.createElement(RunHeader, {
          run,
          fileChanges: [],
          onShowFiles: () => {},
          filesOpen: false,
        }),
      );
    });
    const links = [...container.querySelectorAll('a.run-pr')].map((a) => a.getAttribute('href'));
    expect(links).toEqual(['https://github.com/org/repo/pull/2']);
  });
});
