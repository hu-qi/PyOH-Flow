import * as Blockly from 'blockly/core';
import { pythonGenerator, Order } from 'blockly/python';
import type { Board } from '../core/projects';
import { BoardConstraintError, formatWarnings, validatePinUsage } from '../core/boardManifest';
import { collectBlockTypes, collectPinUses } from './pinUsage';
import { isCustomBlockRegistered } from './customBlocks';
import { getFirmwareProfile, isBlockAvailable } from '../core/firmwareProfile';
import { countLines, extractCodeMap, wrapHandlersWithMarkers, type CodeMap } from './codeMap';
import { CodeGuardError, checkApiUsage, detectPinConflicts } from '../core/codeGuard';

let board: Board = 'generic';

/** 自定义拓展积木是否已注册（用于放行固件能力表之外的类型）。 */
function isCustomBlockType(type: string): boolean {
  return isCustomBlockRegistered(type);
}
let initialized = false;

export function registerPythonGenerators(): void {
  if (initialized) return;
  initialized = true;
  const g = pythonGenerator;
  const val = (block: Blockly.Block, name: string, fallback: string) => g.valueToCode(block, name, Order.NONE) || fallback;
  const pin = (block: Blockly.Block, key = 'PIN') => String(Number(block.getFieldValue(key)));
  const percent = (block: Blockly.Block) => Math.round(Number(block.getFieldValue('DUTY')) * 65535 / 100);
  const adcExpr = (p: string) => board === 'pico' ? `ADC(${p})` : `ADC(Pin(${p}))`;
  g.forBlock['py_start'] = (b) => {
    const first = b.getInputTargetBlock('DO');
    const code = first ? g.blockToCode(first) : '';
    return `# 程序启动\n${typeof code === 'string' ? code : ''}\n`;
  };
  g.forBlock['py_forever'] = (b) => { return `while True:\n${g.statementToCode(b, 'DO') || '    pass\n'}    time.sleep_ms(1)\n`; };
  g.forBlock['py_wait'] = (b) => { return `time.sleep(${Number(b.getFieldValue('SECONDS'))})\n`; };
  g.forBlock['py_print'] = (b) => `print(${val(b,'TEXT',"''")})\n`;
  g.forBlock['py_ticks'] = () => { return ['time.ticks_ms()',Order.ATOMIC]; };
  g.forBlock['py_gpio_setup'] = (b) => {
    const p=pin(b), m=b.getFieldValue('MODE');
    return `gpio_${p} = Pin(${p}, Pin.${m === 'PULL_UP' ? 'IN, Pin.PULL_UP' : m})\n`;
  };
  g.forBlock['py_gpio_write'] = (b) => { return `Pin(${pin(b)}, Pin.OUT).value(${b.getFieldValue('STATE')})\n`; };
  g.forBlock['py_gpio_read'] = (b) => { return [`Pin(${pin(b)}, Pin.IN).value()`,Order.ATOMIC]; };
  g.forBlock['py_button_pressed'] = (b) => { return [`(Pin(${pin(b)}, Pin.IN, Pin.PULL_UP).value() == 0)`,Order.ATOMIC]; };
  g.forBlock['py_adc_setup'] = (b) => { return `adc_${pin(b)} = ${adcExpr(pin(b))}\n`; };
  g.forBlock['py_adc_read'] = (b) => { return [`${adcExpr(pin(b))}.read_u16()`,Order.ATOMIC]; };
  g.forBlock['py_led_setup'] = (b) => { return `led_${pin(b)} = Pin(${pin(b)}, Pin.OUT)\n`; };
  g.forBlock['py_led_write'] = (b) => { return `Pin(${pin(b)}, Pin.OUT).value(${b.getFieldValue('STATE')})\n`; };
  g.forBlock['py_pwm_set'] = (b) => {
    const p=pin(b);
    return `pwm_${p} = PWM(Pin(${p}), freq=${Number(b.getFieldValue('FREQ'))}, duty_u16=${percent(b)})\n`;
  };
  g.forBlock['py_pwm_off'] = (b) => { return `PWM(Pin(${pin(b)}), duty_u16=0).deinit()\n`; };
  g.forBlock['py_buzzer_tone'] = (b) => {
    const p=pin(b);
    return `buzzer_${p} = PWM(Pin(${p}), freq=${Number(b.getFieldValue('FREQ'))}, duty_u16=${percent(b)})\n`;
  };
  g.forBlock['py_buzzer_off'] = (b) => { return `PWM(Pin(${pin(b)}), duty_u16=0).deinit()\n`; };
  g.forBlock['py_i2c_scan'] = (b) => { return `print(SoftI2C(scl=Pin(${pin(b,'SCL')}), sda=Pin(${pin(b,'SDA')})).scan())\n`; };
  g.forBlock['py_i2c_write'] = (b) => {
    return `SoftI2C(scl=Pin(${pin(b,'SCL')}), sda=Pin(${pin(b,'SDA')})).writeto(${val(b,'ADDRESS','0x40')}, str(${val(b,'DATA',"''")}).encode())\n`;
  };
  g.forBlock['py_uart_write'] = (b) => {
    return `UART(1, baudrate=115200, tx=Pin(${pin(b,'TX')}), rx=Pin(${pin(b,'RX')})).write(str(${val(b,'DATA',"''")}))\n`;
  };
  // Issue #16：给每条语句打标记，生成后提取「积木 → 代码行区间」。
  wrapHandlersWithMarkers(
    g.forBlock as Record<string, ((b: Blockly.Block, ...rest: unknown[]) => unknown) | undefined>,
  );
}

export function generateCode(workspace: Blockly.Workspace, target: Board): string {
  return generateCodeWithMap(workspace, target).code;
}

/**
 * Issue #16：同时返回源码与「积木 → 代码行区间」映射，供编辑器做双向定位。
 */
export function generateCodeWithMap(workspace: Blockly.Workspace, target: Board): { code: string; map: CodeMap } {
  registerPythonGenerators();
  board = target;
  // Issue #5：生成前按板卡 manifest 校验引脚，非法引脚直接阻断并给出积木定位。
  // Issue #11：固件 profile 适配——该固件下不可用的积木在建代码前拦截。
  const profile = getFirmwareProfile(target);
  // 自定义拓展积木不属于内置固件能力表，可用性由 Schema 注册阶段决定，这里放行。
  const disabledUsed = collectBlockTypes(workspace)
    .filter((type) => !isBlockAvailable(target, type) && !isCustomBlockType(type));
  if (disabledUsed.length) {
    throw new CodeGuardError(
      `${profile.board} 固件（${profile.version}）不支持以下积木：`,
      disabledUsed.map((type) => `${type}：${profile.knownLimits[0] ?? '该固件未提供对应运行时'}`),
    );
  }
  const uses = collectPinUses(workspace);
  const { errors, warnings } = validatePinUsage(target, uses);
  if (errors.length) throw new BoardConstraintError(target, errors);
  // Issue #14：资源冲突（同一引脚互斥角色）在生成前拦截。
  const conflicts = detectPinConflicts(uses);
  if (conflicts.length) {
    throw new CodeGuardError(
      `引脚资源冲突（${conflicts.length} 处）：`,
      conflicts.map((c) => `${c.message}（积木 ${c.blocks.map((b) => `${b.blockType}#${b.blockId}`).join('、')}）`),
    );
  }
  const raw = pythonGenerator.workspaceToCode(workspace);
  // 先剥离标记得到干净代码；行号偏移在拼上文件头后再补。
  const staged = extractCodeMap(raw);
  const code = staged.code;
  const machineImports = ['Pin', 'ADC', 'PWM', 'SoftI2C', 'UART']
    .filter(api => new RegExp(`\\b${api}\\s*\\(`).test(code));
  const imports = [
    machineImports.length ? `from machine import ${machineImports.join(', ')}` : '',
    /\btime\./.test(code) ? 'import time' : '',
  ].filter(Boolean).join('\n');
  const warningBlock = formatWarnings(warnings);
  const header = `# PyOH-Flow · MicroPython\n# Board profile: ${target}\n# 请确认设备固件与引脚映射后再运行\n${warningBlock ? warningBlock + '\n' : ''}\n${imports ? imports + '\n\n' : ''}`;
  const body = code.trim() || '# 从左侧拖入「当程序启动」开始编程';
  const source = `${header}${body}\n`;

  // Issue #14：对「最终源码」（含 import 头）做 API 一致性校验——用到的 API 必须已导入，
  // 导入的 API 必须被用到，且不接受 machine.xxx() 的属性写法。
  const apiIssues = checkApiUsage(source);
  if (apiIssues.length) {
    throw new CodeGuardError(
      `生成代码静态校验未通过（${apiIssues.length} 处）：`,
      apiIssues.map((i) => i.message),
    );
  }
  // header 行数 - 1 = 正文相对最终源码的偏移（extractCodeMap 以正文第 1 行为 1）。
  const lineOffset = countLines(header) - 1;
  const shifted = extractCodeMap(raw, lineOffset);
  return { code: source, map: { code: source, ranges: shifted.ranges, byBlock: shifted.byBlock } };
}