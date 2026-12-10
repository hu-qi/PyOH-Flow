/**
 * Issue #17：把建议积木一键插入工作区。
 *
 * 插入位置策略（由近到远）：
 * 1. 当前选中语句块的下一个连接点；
 * 2. 「当程序启动」链条末尾；
 * 3. 工作区左上角独立放置（用户可自行拖动）。
 */
import * as Blockly from 'blockly/core';

export interface InsertOptions {
  /** 预填字段（如 { PIN: '3' }）。 */
  fields?: Record<string, string>;
  /** 优先挂到该积木之后（通常是当前选中块）。 */
  afterBlockId?: string;
}

/** 沿 nextConnection 找到链条最后一个语句块。 */
function chainTail(block: Blockly.Block): Blockly.Block {
  let current = block;
  while (current.getNextBlock()) current = current.getNextBlock()!;
  return current;
}

export function insertSuggestedBlock(
  workspace: Blockly.Workspace,
  blockType: string,
  options: InsertOptions = {},
): Blockly.Block | null {
  const block = workspace.newBlock(blockType);
  // 无头 Workspace（测试/服务端）没有 SVG 与选中能力，按需降级。
  const svgBlock = block as unknown as { initSvg?: () => void; render?: () => void; select?: () => void };
  svgBlock.initSvg?.();
  svgBlock.render?.();
  const select = () => svgBlock.select?.();

  for (const [name, value] of Object.entries(options.fields ?? {})) {
    try {
      block.setFieldValue(value, name);
    } catch {
      /* 字段不存在时忽略：建议来自不可信来源，字段可能对不上 */
    }
  }

  const isStatement = !!block.previousConnection;

  if (isStatement) {
    const anchor = options.afterBlockId ? workspace.getBlockById(options.afterBlockId) : null;
    if (anchor && anchor.nextConnection) {
      anchor.nextConnection.connect(block.previousConnection!);
      select();
      return block;
    }
    // 本项目的入口块 py_start 用「语句输入 DO」承载链条（没有 nextConnection）。
    const start = workspace.getBlocksByType('py_start', false)[0];
    if (start) {
      const first = start.getInputTargetBlock('DO');
      if (!first) {
        const input = start.getInput('DO');
        if (input?.connection) {
          input.connection.connect(block.previousConnection!);
          select();
          return block;
        }
      } else {
        const tail = chainTail(first);
        if (tail.nextConnection) {
          tail.nextConnection.connect(block.previousConnection!);
          select();
          return block;
        }
      }
    }
  }

  // 表达式块或链条不可用：放到工作区左上角
  block.moveBy(60, 60);
  select();
  return block;
}
