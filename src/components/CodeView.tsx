/**
 * Issue #16：代码面板（带行号 + 当前选中积木的行高亮 + 点击行反查积木）。
 */
import { useMemo } from 'react';
import { rangeAtLine, type CodeMap } from '../blockly/codeMap';

type Props = {
  code: string;
  map: CodeMap | null;
  /** 当前选中积木在代码里的行区间。 */
  highlight?: { startLine: number; endLine: number } | null;
  /** 点击某一行时回调：命中积木则返回其 id。 */
  onPickBlock?: (blockId: string) => void;
};

export default function CodeView({ code, map, highlight, onPickBlock }: Props) {
  const lines = useMemo(() => code.split('\n'), [code]);

  return (
    <div className="code-lines" role="textbox" aria-label="生成代码" aria-readonly="true">
      {lines.map((line, index) => {
        const lineNo = index + 1;
        const isHighlighted = !!highlight && lineNo >= highlight.startLine && lineNo <= highlight.endLine;
        const hit = map ? rangeAtLine(map, lineNo) : undefined;
        return (
          <div
            key={lineNo}
            className={`code-line${isHighlighted ? ' hl' : ''}${hit ? ' linked' : ''}`}
            onClick={() => { if (hit && onPickBlock) onPickBlock(hit.blockId); }}
            title={hit ? `定位到积木：${hit.blockType}` : undefined}
          >
            <span className="code-no">{lineNo}</span>
            <span className="code-text">{line || ' '}</span>
          </div>
        );
      })}
    </div>
  );
}
