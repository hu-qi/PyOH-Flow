/**
 * Issue #18：[测试盲区] server/index.mjs（AI 代理服务）测试覆盖。
 *
 * 该文件此前没有任何测试：健康检查、未配置降级、入参校验、CORS、上游失败
 * 映射、历史裁剪、请求体上限全部靠人工验证。这里用真实 http server（随机端口）
 * + mock 全局 fetch 覆盖上述行为，不需要 wasm 构建。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 客户端请求必须用真实 fetch：beforeEach 会把 globalThis.fetch 换成 spy，
// 若测试自身也用 fetch 调本地 server 就会拿到 undefined。
const realFetch = globalThis.fetch.bind(globalThis);

type Served = { url: string; close: () => Promise<void> };

const AI_ENV = {
  AI_BASE_URL: 'https://ai.example.test/v1',
  AI_MODEL: 'test-model',
  AI_API_KEY: 'sk-test',
};

async function startServer(env: Record<string, string> = {}): Promise<Served> {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  const mod = await import('../server/index.mjs');
  const server = mod.server;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let served: Served | null = null;

beforeEach(() => {
  for (const k of [...Object.keys(AI_ENV), 'ALLOWED_ORIGIN']) vi.stubEnv(k, '');
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(async () => {
  if (served) {
    await served.close();
    served = null;
  }
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('server/index.mjs：未配置 AI 服务时的降级', () => {
  it('GET /api/health 返回 aiConfigured=false', async () => {
    served = await startServer();
    const res = await realFetch(`${served.url}/api/health`);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true, aiConfigured: false });
  });

  it('POST /api/chat 在缺少配置时返回 503 与可读错误', async () => {
    served = await startServer();
    const res = await realFetch(`${served.url}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '你好' }),
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('AI 服务尚未配置');
  });

  it('只配置了两个变量时仍视为未配置（三项必须齐全）', async () => {
    served = await startServer({ AI_BASE_URL: AI_ENV.AI_BASE_URL, AI_MODEL: AI_ENV.AI_MODEL });
    const res = await realFetch(`${served.url}/api/health`);
    await expect(res.json()).resolves.toEqual({ ok: true, aiConfigured: false });
  });

  it('未知路由返回 404，方法不匹配同样 404', async () => {
    served = await startServer();
    const notFound = await realFetch(`${served.url}/api/unknown`);
    expect(notFound.status).toBe(404);
    const wrongMethod = await realFetch(`${served.url}/api/chat`);
    expect(wrongMethod.status).toBe(404);
  });
});

describe('server/index.mjs：配置齐全时的请求处理', () => {
  it('健康检查标记 aiConfigured=true', async () => {
    served = await startServer(AI_ENV);
    const res = await realFetch(`${served.url}/api/health`);
    await expect(res.json()).resolves.toEqual({ ok: true, aiConfigured: true });
  });

  it('正常对话返回上游 reply，并把项目上下文与历史带给上游', async () => {
    served = await startServer(AI_ENV);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: '这是回答' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await realFetch(`${served.url}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: '怎么点亮 LED？',
        context: { project: 'demo', board: 'WS63', code: 'print(1)' },
        history: [
          { role: 'user', content: '上一个问题' },
          { role: 'assistant', content: '上一个回答' },
        ],
      }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ reply: '这是回答' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://ai.example.test/v1/chat/completions');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
    const payload = JSON.parse(String(init.body)) as {
      model: string;
      messages: { role: string; content: string }[];
    };
    expect(payload.model).toBe('test-model');
    expect(payload.messages[0].role).toBe('system');
    expect(payload.messages[1].content).toContain('板型：WS63');
    expect(payload.messages.at(-1)).toEqual({ role: 'user', content: '怎么点亮 LED？' });
  });

  it('history 先取最近 8 条再过滤非法角色/非字符串内容（拒绝值会占用名额）', async () => {
    served = await startServer(AI_ENV);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const history = Array.from({ length: 12 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `m${i}`,
    }));
    history.push({ role: 'system', content: '应被过滤' } as never);
    history.push({ role: 'user', content: 42 } as never);

    await realFetch(`${served.url}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi', history }),
    });

    const payload = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as {
      messages: { role: string; content: string }[];
    };
    // 当前实现是 slice(-8) 之后才 filter：末尾 8 条（m6..m11 + 2 条非法值）里
    // 2 条非法值被丢掉后只剩 6 条（system + context + 6 + 当前消息 = 9）。
    expect(payload.messages).toHaveLength(2 + 6 + 1);
    const carried = payload.messages.slice(2, -1).map((m) => m.content);
    expect(carried).toEqual(['m6', 'm7', 'm8', 'm9', 'm10', 'm11']);
    expect(payload.messages.some((m) => m.content === '应被过滤')).toBe(false);
  });

  it('全部合法的 12 条历史只带上最近 8 条', async () => {
    served = await startServer(AI_ENV);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const history = Array.from({ length: 12 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `m${i}`,
    }));
    await realFetch(`${served.url}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi', history }),
    });

    const payload = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as {
      messages: { role: string; content: string }[];
    };
    expect(payload.messages).toHaveLength(2 + 8 + 1);
    expect(payload.messages.slice(2, -1).map((m) => m.content)).toEqual([
      'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10', 'm11',
    ]);
  });

  it('message 为空或超长时返回 400，且不调用上游', async () => {
    served = await startServer(AI_ENV);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const empty = await realFetch(`${served.url}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '   ' }),
    });
    expect(empty.status).toBe(400);

    const tooLong = await realFetch(`${served.url}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'x'.repeat(4001) }),
    });
    expect(tooLong.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('上游 2xx 但错误体不是 JSON 时走通用 502，且不泄露上游正文', async () => {
    served = await startServer(AI_ENV);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('upstream boom', { status: 500 })),
    );
    const res = await realFetch(`${served.url}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('AI 服务暂不可用，请稍后重试');
    expect(body.error).not.toContain('upstream boom');
  });

  it('上游非 2xx 且错误体是 JSON 时，502 文案带上游状态码但不含正文', async () => {
    served = await startServer(AI_ENV);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { message: 'secret-upstream-detail' } }), { status: 500 }),
      ),
    );
    const res = await realFetch(`${served.url}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('(500)');
    expect(body.error).not.toContain('secret-upstream-detail');
  });

  it('上游返回结构不正确（缺少 content）时返回 502', async () => {
    served = await startServer(AI_ENV);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [] }), { status: 200 })),
    );
    const res = await realFetch(`${served.url}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    });
    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toEqual({ error: 'AI 服务响应格式不正确' });
  });

  it('请求体超过 48KB 上限时服务端直接断开连接（拒绝处理，不返回响应体）', async () => {
    served = await startServer(AI_ENV);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'x' } }] }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    // 当前实现是 readBody 内 req.destroy()，客户端表现为连接被关闭（fetch reject），
    // 而非返回 JSON 错误码；这里固化该行为，避免后续误以为会拿到 4xx/5xx。
    await expect(
      realFetch(`${served.url}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'hi', padding: 'x'.repeat(60 * 1024) }),
      }),
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('server/index.mjs：CORS 行为', () => {
  it('配置 ALLOWED_ORIGIN 且 Origin 匹配时回写 CORS 头', async () => {
    served = await startServer({ ...AI_ENV, ALLOWED_ORIGIN: 'https://app.example.test' });
    const res = await realFetch(`${served.url}/api/health`, {
      headers: { Origin: 'https://app.example.test' },
    });
    expect(res.headers.get('access-control-allow-origin')).toBe('https://app.example.test');
    expect(res.headers.get('vary')).toBe('Origin');
  });

  it('Origin 不匹配时不回写 CORS 头', async () => {
    served = await startServer({ ...AI_ENV, ALLOWED_ORIGIN: 'https://app.example.test' });
    const res = await realFetch(`${served.url}/api/health`, {
      headers: { Origin: 'https://evil.example.test' },
    });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('预检请求返回 204 与允许的方法/头', async () => {
    served = await startServer({ ...AI_ENV, ALLOWED_ORIGIN: 'https://app.example.test' });
    const res = await realFetch(`${served.url}/api/chat`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://app.example.test', 'Access-Control-Request-Method': 'POST' },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-methods')).toContain('POST');
    expect(res.headers.get('access-control-allow-headers')).toContain('Content-Type');
  });
});
