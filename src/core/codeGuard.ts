/**
 * Issue #14：代码静态校验（引脚 / 资源冲突 / API 合法性）。
 *
 * 在 Issue #5 的板卡 manifest 之上补两类「manifest 判不了」的问题：
 * 1. 资源冲突：同一引脚被赋予互斥角色（如 ADC 采样 + PWM 输出、I2C SCL + GPIO 输出）；
 * 2. API 合法性：生成代码用到的 machine API 必须与生成的 import 一致，
 *    否则跑起来就是 NameError（生成器回归最容易踩的坑）。
 *
 * 所有问题都带积木定位（blockType#blockId + 字段），可直接指回画布上的积木。
 */
import type { Board } from './projects';
import type { PinFunction } from './boardManifest';
import type { PinUse } from './boardManifest';
import { validatePinUsage } from './boardManifest';

/** 引脚角色互斥组：同一引脚上，不同组之间不能共存。 */
const ROLE_GROUP: Record<PinFunction, 'digital_out' | 'analog_in' | 'bus' | 'pulse'> = {
  gpio: 'digital_out',
  adc: 'analog_in',
  i2c: 'bus',
  uart: 'bus',
  pwm: 'pulse',
};

/** 允许共存的组对（其余组合视为冲突）。 */
const COMPATIBLE_GROUPS: ReadonlySet<string> = new Set([
  // 数字口与总线可共存（例如同一引脚先当 GPIO 再切 I2C 在硬件上并不安全，但由于生成器
  // 语义是「最终配置」，这里只放行 pulse/digital_out 的显式 PWM 叠加）。
  'pulse|digital_out',
  'digital_out|pulse',
]);

export interface PinConflict {
  pin: number;
  roles: PinFunction[];
  message: string;
  blocks: { blockId: string; blockType: string; field: string }[];
}

export class CodeGuardError extends Error {
  readonly issues: string[];

  constructor(title: string, issues: string[]) {
    super(`${title}\n${issues.map((i) => `· ${i}`).join('\n')}`);
    this.name = 'CodeGuardError';
    this.issues = issues;
  }
}

/**
 * 同一引脚被多个互斥角色使用时返回冲突列表。
 * `gpio` 与 `pwm` 视为同一输出引脚的可叠加配置，不报冲突。
 */
export function detectPinConflicts(uses: readonly PinUse[]): PinConflict[] {
  const byPin = new Map<number, PinUse[]>();
  for (const use of uses) {
    const list = byPin.get(use.pin) ?? [];
    list.push(use);
    byPin.set(use.pin, list);
  }

  const conflicts: PinConflict[] = [];
  for (const [pin, pinUses] of byPin) {
    const roles = [...new Set(pinUses.map((u) => u.fn))];
    if (roles.length < 2) continue;
    let conflict = false;
    for (let i = 0; i < roles.length && !conflict; i += 1) {
      for (let j = i + 1; j < roles.length; j += 1) {
        const key = `${ROLE_GROUP[roles[i]]}|${ROLE_GROUP[roles[j]]}`;
        if (ROLE_GROUP[roles[i]] !== ROLE_GROUP[roles[j]] && !COMPATIBLE_GROUPS.has(key)) {
          conflict = true;
          break;
        }
      }
    }
    if (!conflict) continue;
    conflicts.push({
      pin,
      roles,
      message: `引脚 ${pin} 被同时用作 ${roles.join(' + ')}（角色互斥，硬件上会互相踩踏）`,
      blocks: pinUses.map((u) => ({ blockId: u.blockId, blockType: u.blockType, field: u.field })),
    });
  }
  return conflicts;
}

/** 生成器允许出现的 machine API 与其导入名一致。 */
export const MACHINE_APIS = ['Pin', 'ADC', 'PWM', 'SoftI2C', 'UART'] as const;

export interface ApiIssue {
  kind: 'missing_import' | 'unused_import' | 'unknown_api';
  api: string;
  message: string;
}

/**
 * 校验生成代码的 API 一致性：
 * - 用到的 machine API 必须在 `from machine import ...` 中；
 * - 导入的 machine API 必须真的被用到（避免生成器无谓扩大导入面）；
 * - 出现 `machine.xxx(` 这种非约定写法视为 unknown_api。
 */
export function checkApiUsage(code: string): ApiIssue[] {
  const issues: ApiIssue[] = [];
  const importMatch = /from machine import ([^\n]+)/.exec(code);
  const imported = importMatch
    ? importMatch[1].split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  for (const api of MACHINE_APIS) {
    const used = new RegExp(`\\b${api}\\s*\\(`).test(code);
    const has = imported.includes(api);
    if (used && !has) {
      issues.push({
        kind: 'missing_import',
        api,
        message: `生成代码使用了 ${api}()，但缺少 “from machine import ${api}”`,
      });
    }
    if (!used && has) {
      issues.push({
        kind: 'unused_import',
        api,
        message: `导入了 ${api} 但生成代码未使用（导入面应收敛）`,
      });
    }
  }

  for (const match of code.matchAll(/\bmachine\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
    issues.push({
      kind: 'unknown_api',
      api: match[1],
      message: `出现 machine.${match[1]}() 调用：生成器约定是从 machine 直接导入符号，不接受模块属性写法`,
    });
  }
  return issues;
}

/** 编辑器实时提示：把 manifest 校验与资源冲突合并成可直接渲染的提示列表。 */
export interface EditorHint {
  level: 'error' | 'warning';
  message: string;
}

/**
 * Issue #13：拖拽/编辑后即可用的实时提示。
 * 与生成期的差别：这里只做提示、不抛错，保证编辑过程不中断。
 */
export function collectEditorHints(board: Board, uses: readonly PinUse[]): EditorHint[] {
  const { errors, warnings } = validatePinUsage(board, uses);
  const hints: EditorHint[] = [
    ...errors.map((e) => ({ level: 'error' as const, message: e.message })),
    ...detectPinConflicts(uses).map((c) => ({ level: 'error' as const, message: c.message })),
    ...warnings.map((w) => ({ level: 'warning' as const, message: w.message })),
  ];
  return hints;
}
