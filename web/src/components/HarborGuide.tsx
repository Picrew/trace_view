import { useState } from 'react';
import trajectory from '../../../docs/harbor/agent/trajectory.json?raw';
import messages from '../../../docs/harbor/trajectory.native.json?raw';
import rollouts from '../../../docs/harbor/rollouts.jsonl?raw';
import { IconChevron, IconClose, IconFiles, IconInfo, IconLock } from './Icons.js';
import { CopyButton } from './JsonView.js';

// Keep the examples users copy identical to the importable files in the guide.
const examples = [
  { file: 'agent/trajectory.json', label: 'Harbor trial · ATIF steps', source: trajectory },
  { file: 'trajectory.native.json', label: 'Native messages', source: messages },
  { file: 'rollouts.jsonl', label: 'One rollout per line', source: rollouts },
];

export function HarborGuide({ onChoose, onClose }: {
  onChoose: () => void;
  onClose: () => void;
}): JSX.Element {
  const [example, setExample] = useState(examples[0]);
  const lines = example.source.trimEnd().split('\n');
  return (
    <>
      <header>
        <h2 id="harbor-guide-title">Import Harbor rollouts</h2>
        <button className="icon-btn" onClick={onClose} aria-label="Close import guide"><IconClose /></button>
      </header>
      <div className="guide-body">
        <p>Click a filename to preview its format. Choose or drop one or more <code>.json</code> or <code>.jsonl</code> files.</p>
        <div className="guide-examples" role="group" aria-label="Preview a file format">
          {examples.map(item => (
            <button key={item.file} aria-pressed={item === example} onClick={() => setExample(item)}>
              <IconFiles />
              <code>{item.file}</code>
              <span>{item.label}</span>
              <IconChevron size={12} />
            </button>
          ))}
        </div>
        <div className="guide-sample">
          <div className="guide-caption">
            {example.file.endsWith('.jsonl')
              ? 'JSONL · One object per line, no outer array'
              : 'JSON · One rollout'}
            <CopyButton key={example.file} text={example.source} label="Copy example" />
          </div>
          <pre aria-label={example.file}>{lines.map((line, index) => (
            <span key={index} className="guide-line" data-line={index + 1}>
              {line.split(/("[a-z_]+")(?=:)/g).map((part, i) =>
                i % 2 ? <span className="jv-key" key={i}>{part}</span> : part
              )}
              {index < lines.length - 1 && '\n'}
            </span>
          ))}</pre>
        </div>
        <p className="guide-note">
          <IconInfo />
          <span>Scores and file paths alone can’t reconstruct a run. If you have <code>result.json</code>, look for <code>agent/trajectory.json</code> in the same trial folder.</span>
        </p>
      </div>
      <footer>
        <span><IconLock size={13} />Local copies only. Originals stay unchanged.</span>
        <button className="guide-choose" onClick={onChoose}>Import files…</button>
      </footer>
    </>
  );
}
