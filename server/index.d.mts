// Issue #18：为 tests/server-api.test.ts 提供 server/index.mjs 的类型声明
// （.mjs 源码本身不加 JSDoc 类型，测试里只用到导出的 http.Server 实例）。
import type { Server } from 'node:http';

export declare const server: Server;
