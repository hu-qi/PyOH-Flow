/**
 * Issue #3：Web Serial 握手与 REPL 状态机测试（覆盖所有连接/断连场景）。
 */
import { describe, expect, it } from 'vitest';
import {
  INITIAL_CONTEXT,
  MAX_SCRIPT_BYTES,
  ReplStateMachine,
  canExecute,
  transition,
  type ConnectionState,
  type MachineContext,
} from '../src/hardware/replStateMachine';

function ctx(overrides: Partial<MachineContext> = {}): MachineContext {
  return { ...INITIAL_CONTEXT, ...overrides };
}

function run(
  state: ConnectionState,
  event: Parameters<typeof transition>[2],
  context: MachineContext = ctx(),
) {
  return transition(state, context, event);
}

describe('连接握手：disconnected → connecting → connected → repl-ready', () => {
  it('CONNECT_REQUEST 从 disconnected 进入 connecting 并要求开端口', () => {
    const out = run('disconnected', { type: 'CONNECT_REQUEST' });
    expect(out.state).toBe('connecting');
    expect(out.actions).toEqual(['open-port']);
  });

  it('connecting 期间重复 CONNECT_REQUEST 不会重开端口', () => {
    const out = run('connecting', { type: 'CONNECT_REQUEST' });
    expect(out.state).toBe('connecting');
    expect(out.actions).toEqual([]);
  });

  it('PORT_OPENED 进入 connected（尚无 REPL 就绪）', () => {
    expect(run('connecting', { type: 'PORT_OPENED' }).state).toBe('connected');
  });

  it('看到 >>> 提示符（HELLO_OK）才进入 repl-ready', () => {
    expect(canExecute('connected')).toBe(false);
    const out = run('connected', { type: 'HELLO_OK' });
    expect(out.state).toBe('repl-ready');
    expect(canExecute(out.state)).toBe(true);
  });

  it('HELLO_OK 会清零重连计数', () => {
    const out = run('connected', { type: 'HELLO_OK' }, ctx({ reconnectAttempts: 2 }));
    expect(out.context.reconnectAttempts).toBe(0);
  });

  it('HELLO_TIMEOUT 进入 error 并给出可读原因', () => {
    const out = run('connected', { type: 'HELLO_TIMEOUT' });
    expect(out.state).toBe('error');
    expect(out.error).toContain('未检测到 MicroPython REPL');
  });
});

describe('断连与重连', () => {
  it('DISCONNECT 从任意活动态回到 disconnected 并关端口', () => {
    for (const state of ['connecting', 'connected', 'repl-ready', 'executing', 'monitor-only'] as const) {
      const out = run(state, { type: 'DISCONNECT' });
      expect(out.state).toBe('disconnected');
      expect(out.actions).toContain('close-port');
    }
  });

  it('PORT_ERROR 未超过上限时调度重连', () => {
    const out = run('connecting', { type: 'PORT_ERROR', message: 'device unplugged' });
    expect(out.state).toBe('error');
    expect(out.actions).toEqual(['close-port', 'schedule-reconnect']);
    expect(out.context.reconnectAttempts).toBe(1);
    expect(out.error).toBe('device unplugged');
  });

  it('重连次数达到上限后不再调度重连', () => {
    const out = run('connecting', { type: 'PORT_ERROR' }, ctx({ reconnectAttempts: 3, maxReconnectAttempts: 3 }));
    expect(out.actions).toEqual(['close-port']);
    expect(out.context.reconnectAttempts).toBe(4);
  });

  it('重连成功（PORT_OPENED + HELLO_OK）后计数被清零', () => {
    let out = run('disconnected', { type: 'CONNECT_REQUEST' }, ctx({ reconnectAttempts: 2 }));
    out = transition(out.state, out.context, { type: 'PORT_OPENED' });
    out = transition(out.state, out.context, { type: 'HELLO_OK' });
    expect(out.state).toBe('repl-ready');
    expect(out.context.reconnectAttempts).toBe(0);
  });

  it('断连后再次连接可回到 repl-ready（完整重连路径）', () => {
    const machine = new ReplStateMachine();
    machine.dispatch({ type: 'CONNECT_REQUEST' });
    machine.dispatch({ type: 'PORT_OPENED' });
    machine.dispatch({ type: 'HELLO_OK' });
    expect(machine.state).toBe('repl-ready');

    machine.dispatch({ type: 'DISCONNECT' });
    expect(machine.state).toBe('disconnected');

    machine.dispatch({ type: 'CONNECT_REQUEST' });
    machine.dispatch({ type: 'PORT_OPENED' });
    machine.dispatch({ type: 'HELLO_OK' });
    expect(machine.state).toBe('repl-ready');
    expect(machine.canExecute).toBe(true);
  });
});

describe('REPL 执行前置条件', () => {
  it('repl-ready 下执行请求进入 executing 并发出 Ctrl-C/Ctrl-A 动作', () => {
    const out = run('repl-ready', { type: 'EXEC_REQUEST', codeBytes: 100 });
    expect(out.state).toBe('executing');
    expect(out.actions).toEqual(['send-interrupt', 'enter-raw-repl']);
  });

  it('未就绪时执行请求被拒绝并给出提示', () => {
    for (const state of ['disconnected', 'connecting', 'connected'] as const) {
      const out = run(state, { type: 'EXEC_REQUEST', codeBytes: 10 });
      expect(out.state).toBe(state);
      expect(out.error).toContain('REPL 未就绪');
    }
  });

  it('超过 16KB 的脚本被拒绝', () => {
    const out = run('repl-ready', { type: 'EXEC_REQUEST', codeBytes: MAX_SCRIPT_BYTES + 1 });
    expect(out.state).toBe('repl-ready');
    expect(out.error).toContain('16 KB');
  });

  it('执行成功回到 repl-ready', () => {
    expect(run('executing', { type: 'EXEC_DONE' }).state).toBe('repl-ready');
  });

  it('执行失败回到 repl-ready 并请求中断', () => {
    const out = run('executing', { type: 'EXEC_FAIL', message: 'SyntaxError' });
    expect(out.state).toBe('repl-ready');
    expect(out.actions).toEqual(['send-interrupt']);
    expect(out.error).toBe('SyntaxError');
  });

  it('INTERRUPT 从执行态回到 repl-ready', () => {
    expect(run('executing', { type: 'INTERRUPT' }).state).toBe('repl-ready');
  });
});

describe('监视模式（小鸿 WS63：只读日志）', () => {
  it('开启监视模式后连接直接进入 monitor-only，不经过 REPL', () => {
    let out = run('disconnected', { type: 'SET_MONITOR_ONLY', enabled: true });
    expect(out.state).toBe('disconnected');
    out = transition(out.state, out.context, { type: 'CONNECT_REQUEST' });
    out = transition(out.state, out.context, { type: 'PORT_OPENED' });
    expect(out.state).toBe('monitor-only');
    out = transition(out.state, out.context, { type: 'HELLO_OK' });
    expect(out.state).toBe('monitor-only');
  });

  it('监视模式下执行请求被拒绝', () => {
    const out = run('monitor-only', { type: 'EXEC_REQUEST', codeBytes: 10 });
    expect(out.state).toBe('monitor-only');
    expect(out.error).toContain('仅支持串口日志监视');
  });

  it('运行中切到监视模式会中断并退出 raw REPL', () => {
    const out = run('executing', { type: 'SET_MONITOR_ONLY', enabled: true });
    expect(out.state).toBe('monitor-only');
    expect(out.actions).toEqual(['send-interrupt', 'exit-raw-repl']);
  });

  it('关闭监视模式回到 connected（仍需 >>> 才进 REPL）', () => {
    const out = run('monitor-only', { type: 'SET_MONITOR_ONLY', enabled: false });
    expect(out.state).toBe('connected');
    expect(canExecute(out.state)).toBe(false);
  });

  it('监视模式下 HELLO_TIMEOUT 不报错（本来就没有 REPL）', () => {
    const out = run('connected', { type: 'HELLO_TIMEOUT' }, ctx({ monitorOnly: true }));
    expect(out.state).toBe('monitor-only');
    expect(out.error).toBeUndefined();
  });
});

describe('ReplStateMachine 包装', () => {
  it('canExecute 同时要求 repl-ready 且非监视模式', () => {
    const machine = new ReplStateMachine();
    expect(machine.canExecute).toBe(false);
    machine.dispatch({ type: 'CONNECT_REQUEST' });
    machine.dispatch({ type: 'PORT_OPENED' });
    machine.dispatch({ type: 'HELLO_OK' });
    expect(machine.canExecute).toBe(true);
    machine.setMonitorOnly(true);
    expect(machine.canExecute).toBe(false);
  });

  it('未知/无关事件不改变状态', () => {
    const out = run('repl-ready', { type: 'EXEC_DONE' });
    expect(out.state).toBe('repl-ready');
    expect(out.actions).toEqual([]);
  });

  it('context 对外只读快照（修改不影响内部）', () => {
    const machine = new ReplStateMachine();
    const snapshot = machine.context;
    snapshot.reconnectAttempts = 99;
    expect(machine.context.reconnectAttempts).toBe(0);
  });
});
