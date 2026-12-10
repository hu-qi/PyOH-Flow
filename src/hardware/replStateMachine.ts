/**
 * Issue #3：Web Serial 握手与 MicroPython REPL 状态机。
 *
 * 现状问题：连接、REPL 模式、执行、断连全靠零散布尔量，断连后 UI 与内部状态会不一致，
 * REPL 执行也没有前置条件（在非 raw REPL 状态下发 Ctrl-A/Ctrl-D 会静默失败）。
 *
 * 这里把连接/REPL 生命周期收敛成一个**纯状态机**：输入状态+事件，输出新状态+待执行动作。
 * 纯函数便于单测覆盖所有转换（Issue #3 验收：单元测试覆盖状态转换）。
 */

export type ConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'repl-ready'
  | 'executing'
  | 'monitor-only'
  | 'error';

export type ConnectionEvent =
  | { type: 'CONNECT_REQUEST' }
  | { type: 'PORT_OPENED' }
  | { type: 'HELLO_OK' }
  | { type: 'HELLO_TIMEOUT' }
  | { type: 'PORT_ERROR'; message?: string }
  | { type: 'EXEC_REQUEST'; codeBytes: number }
  | { type: 'EXEC_DONE' }
  | { type: 'EXEC_FAIL'; message?: string }
  | { type: 'INTERRUPT' }
  | { type: 'DISCONNECT' }
  | { type: 'SET_MONITOR_ONLY'; enabled: boolean };

/** 状态机要求调用方执行的副作用（IO 不在状态机里做）。 */
export type ReplAction =
  | 'open-port'
  | 'send-interrupt'
  | 'enter-raw-repl'
  | 'exit-raw-repl'
  | 'schedule-reconnect'
  | 'close-port';

export interface MachineOutput {
  state: ConnectionState;
  actions: ReplAction[];
  /** 面向用户的错误文案（仅 error 态出现）。 */
  error?: string;
  /** 已排队的重连次数（供退避策略使用）。 */
  reconnectAttempts: number;
}

export interface MachineContext {
  /** WS63 等 C SDK 板型：只监视日志，永不进入 REPL。 */
  monitorOnly: boolean;
  reconnectAttempts: number;
  maxReconnectAttempts: number;
}

export const INITIAL_CONTEXT: MachineContext = {
  monitorOnly: false,
  reconnectAttempts: 0,
  maxReconnectAttempts: 3,
};

/** 单帧执行上限，与 SerialConnection 的 16KB 约定保持一致。 */
export const MAX_SCRIPT_BYTES = 16000;

/** 只有 raw REPL 就绪且不在执行中才允许下发脚本。 */
export function canExecute(state: ConnectionState): boolean {
  return state === 'repl-ready';
}

/**
 * 纯转换函数：`machine(state, ctx, event) -> { state, ctx, actions, error }`。
 * 不做任何 IO；调用方按 actions 执行真实操作。
 */
export function transition(
  state: ConnectionState,
  context: MachineContext,
  event: ConnectionEvent,
): { state: ConnectionState; context: MachineContext; actions: ReplAction[]; error?: string } {
  const ctx: MachineContext = { ...context };
  switch (event.type) {
    case 'SET_MONITOR_ONLY': {
      ctx.monitorOnly = event.enabled;
      // 切到监视模式后，REPL 相关状态一律回落到 connected/monitor-only
      if (event.enabled && (state === 'repl-ready' || state === 'executing')) {
        return { state: 'monitor-only', context: ctx, actions: ['send-interrupt', 'exit-raw-repl'] };
      }
      if (!event.enabled && state === 'monitor-only') {
        return { state: 'connected', context: ctx, actions: [] };
      }
      return { state, context: ctx, actions: [] };
    }
    case 'CONNECT_REQUEST': {
      if (state === 'connecting' || state === 'connected' || state === 'repl-ready' || state === 'executing') {
        return { state, context: ctx, actions: [] };
      }
      return { state: 'connecting', context: ctx, actions: ['open-port'] };
    }
    case 'PORT_OPENED': {
      if (state !== 'connecting') return { state, context: ctx, actions: [] };
      if (ctx.monitorOnly) return { state: 'monitor-only', context: ctx, actions: [] };
      return { state: 'connected', context: ctx, actions: [] };
    }
    case 'HELLO_OK': {
      if (state !== 'connected') return { state, context: ctx, actions: [] };
      if (ctx.monitorOnly) return { state: 'monitor-only', context: ctx, actions: [] };
      ctx.reconnectAttempts = 0;
      return { state: 'repl-ready', context: ctx, actions: [] };
    }
    case 'HELLO_TIMEOUT': {
      if (ctx.monitorOnly) return { state: 'monitor-only', context: ctx, actions: [] };
      return {
        state: 'error',
        context: ctx,
        actions: [],
        error: '未检测到 MicroPython REPL 提示符（>>>）：请确认固件支持 REPL，或该板型仅支持串口日志监视',
      };
    }
    case 'PORT_ERROR': {
      ctx.reconnectAttempts += 1;
      const canRetry = ctx.reconnectAttempts <= ctx.maxReconnectAttempts;
      return {
        state: 'error',
        context: ctx,
        actions: canRetry ? ['close-port', 'schedule-reconnect'] : ['close-port'],
        error: event.message ?? '串口连接失败',
      };
    }
    case 'EXEC_REQUEST': {
      // 状态或上下文任一标记为监视模式都拒绝执行（WS63 C SDK 不提供 REPL）。
      if (ctx.monitorOnly || state === 'monitor-only') {
        return {
          state: state === 'monitor-only' ? state : 'monitor-only',
          context: ctx,
          actions: [],
          error: '当前板型仅支持串口日志监视，不能执行 MicroPython 脚本',
        };
      }
      if (!canExecute(state)) {
        return { state, context: ctx, actions: [], error: 'REPL 未就绪，请先连接并等待 >>> 提示符' };
      }
      if (event.codeBytes > MAX_SCRIPT_BYTES) {
        return { state, context: ctx, actions: [], error: '脚本大于 16 KB，请分段发送' };
      }
      return { state: 'executing', context: ctx, actions: ['send-interrupt', 'enter-raw-repl'] };
    }
    case 'EXEC_DONE': {
      if (state !== 'executing') return { state, context: ctx, actions: [] };
      return { state: 'repl-ready', context: ctx, actions: [] };
    }
    case 'EXEC_FAIL': {
      if (state !== 'executing') return { state, context: ctx, actions: [] };
      return {
        state: 'repl-ready',
        context: ctx,
        actions: ['send-interrupt'],
        error: event.message ?? '脚本执行失败，已发送 Ctrl-C 中断',
      };
    }
    case 'INTERRUPT': {
      if (state === 'disconnected' || state === 'connecting') return { state, context: ctx, actions: [] };
      return {
        state: ctx.monitorOnly ? 'monitor-only' : 'repl-ready',
        context: ctx,
        actions: ['send-interrupt'],
      };
    }
    case 'DISCONNECT': {
      ctx.reconnectAttempts = 0;
      return { state: 'disconnected', context: ctx, actions: ['close-port'] };
    }
    default:
      return { state, context: ctx, actions: [] };
  }
}

/** 有状态包装：记录当前状态/上下文，按顺序返回动作。 */
export class ReplStateMachine {
  private current: ConnectionState = 'disconnected';

  private ctx: MachineContext = { ...INITIAL_CONTEXT };

  get state(): ConnectionState {
    return this.current;
  }

  get context(): MachineContext {
    return { ...this.ctx };
  }

  get canExecute(): boolean {
    return canExecute(this.current) && !this.ctx.monitorOnly;
  }

  setMonitorOnly(enabled: boolean): MachineOutput {
    return this.dispatch({ type: 'SET_MONITOR_ONLY', enabled });
  }

  dispatch(event: ConnectionEvent): MachineOutput {
    const result = transition(this.current, this.ctx, event);
    this.current = result.state;
    this.ctx = result.context;
    return {
      state: result.state,
      actions: result.actions,
      error: result.error,
      reconnectAttempts: this.ctx.reconnectAttempts,
    };
  }
}
