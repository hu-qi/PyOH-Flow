/** Web Serial transports raw bytes; executing code requires a compatible MicroPython REPL. */
import { ReplStateMachine, type ConnectionState } from './replStateMachine';
type PortReader = ReadableStreamDefaultReader<Uint8Array>;
type SerialPortLike = {
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  open(options: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
};
type NavigatorSerial = { requestPort(): Promise<SerialPortLike> };

export class SerialConnection {
  private port: SerialPortLike | null = null;
  private reader: PortReader | null = null;
  private reading: Promise<void> | null = null;
  private onData: (data: string) => void;
  private onStatus: (connected: boolean) => void;
  /** Issue #3：连接/REPL 生命周期状态机（纯逻辑在 replStateMachine.ts）。 */
  readonly repl = new ReplStateMachine();

  constructor(onData: (data: string) => void, onStatus: (connected: boolean) => void) {
    this.onData = onData;
    this.onStatus = onStatus;
  }
  static isSupported(): boolean { return typeof navigator !== 'undefined' && 'serial' in navigator; }
  get connected(): boolean { return this.port !== null; }
  get state(): ConnectionState { return this.repl.state; }

  /** WS63 等 C SDK 板型：只监视日志，不进入 REPL（Issue #3）。 */
  setMonitorOnly(enabled: boolean): void {
    const out = this.repl.setMonitorOnly(enabled);
    if (out.error) this.onData(`\n[模式切换] ${out.error}\n`);
  }

  async connect(baudRate = 115200): Promise<void> {
    if (this.port) return;
    if (!SerialConnection.isSupported()) throw new Error('浏览器不支持 Web Serial，请使用桌面版 Chrome / Edge（HTTPS 或 localhost）');
    this.repl.dispatch({ type: 'CONNECT_REQUEST' });
    let port: SerialPortLike;
    try {
      const serial = (navigator as Navigator & { serial: NavigatorSerial }).serial;
      port = await serial.requestPort();
      await port.open({ baudRate });
    } catch (e) {
      const out = this.repl.dispatch({ type: 'PORT_ERROR', message: String(e) });
      if (out.error) this.onData(`\n[连接失败] ${out.error}\n`);
      throw e;
    }
    this.port = port;
    this.repl.dispatch({ type: 'PORT_OPENED' });
    this.onStatus(true);
    this.reading = this.readLoop(port);
  }

  private async readLoop(port: SerialPortLike): Promise<void> {
    try {
      while (port.readable && this.port === port) {
        const reader = port.readable.getReader();
        this.reader = reader;
        try {
          while (this.port === port) {
            const {value,done} = await reader.read();
            if (done) break;
            if (value) {
              const text = new TextDecoder().decode(value);
              this.onData(text);
              // Issue #3：看到 >>> 提示符即认为 raw REPL 就绪（握手完成）。
              if (text.includes('>>>') && this.repl.state === 'connected') this.repl.dispatch({ type: 'HELLO_OK' });
            }
          }
        } catch (e) {
          const out = this.repl.dispatch({ type: 'PORT_ERROR', message: String(e) });
          this.onData(`\n[串口读取错误] ${String(e)}${out.error ? `（${out.error}）` : ''}\n`);
        }
        finally { reader.releaseLock(); if(this.reader===reader) this.reader=null; }
        if (this.port === port) break;
      }
    } finally {
      if (this.port === port) { this.port = null; this.onStatus(false); }
    }
  }

  async write(data: Uint8Array | string): Promise<void> {
    if (!this.port?.writable) throw new Error('未连接串口设备');
    const writer = this.port.writable.getWriter();
    try { await writer.write(typeof data === 'string' ? new TextEncoder().encode(data) : data); }
    finally { writer.releaseLock(); }
  }

  /** MicroPython raw-REPL paste protocol; *not* a firmware flasher. */
  async executeMicroPython(code: string): Promise<void> {
    if (!this.port) throw new Error('请先连接运行 MicroPython 的设备');
    const codeBytes = new TextEncoder().encode(code).length;
    // Issue #3：执行前必须经过状态机（REPL 就绪 / 非监视模式 / 体积上限）。
    const gate = this.repl.dispatch({ type: 'EXEC_REQUEST', codeBytes });
    if (gate.error) throw new Error(gate.error);
    try {
      await this.write(new Uint8Array([3, 3])); // Ctrl-C: interrupt active program
      await new Promise(resolve => setTimeout(resolve, 150));
      await this.write(new Uint8Array([1])); // Ctrl-A: raw REPL mode
      await new Promise(resolve => setTimeout(resolve, 200));
      await this.write(code.replace(/\r\n/g, '\n'));
      await this.write(new Uint8Array([4])); // Ctrl-D: execute buffer
      this.repl.dispatch({ type: 'EXEC_DONE' });
    } catch (e) {
      const out = this.repl.dispatch({ type: 'EXEC_FAIL', message: String(e) });
      if (out.error) throw new Error(out.error);
      throw e;
    }
  }

  async stop(): Promise<void> { await this.write(new Uint8Array([3, 3])); }

  async disconnect(): Promise<void> {
    const port = this.port;
    this.repl.dispatch({ type: 'DISCONNECT' });
    if (!port) return;
    this.port = null;
    if (this.reader) { try { await this.reader.cancel(); } catch { /* already released */ } }
    try { await this.reading; } catch { /* reader already handled */ }
    await port.close();
    this.onStatus(false);
  }
}
