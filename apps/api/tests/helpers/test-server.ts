import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';

export interface TestResponse {
  status: number;
  headers: Headers;
  rawText: string;
  rawBuffer: Buffer;
  cookies: Record<string, string>;
  json<T = Record<string, unknown>>(): Promise<T>;
  text(): Promise<string>;
  read(): Promise<Buffer>;
}

export interface RequestOptions {
  headers?: Record<string, string>;
  json?: unknown;
  body?: string | Buffer | FormData;
  cookies?: Record<string, string>;
}

export class TestClient {
  public readonly baseUrl: string;

  public readonly cookieJar = new Map<string, string>();

  private server: http.Server | null = null;

  constructor(
    private readonly app: Express,
    baseUrl?: string,
  ) {
    this.baseUrl = baseUrl ?? '';
  }

  static async create(app: Express): Promise<TestClient> {
    const server = http.createServer(app);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    const client = new TestClient(app, `http://127.0.0.1:${addr.port}`);
    client.server = server;
    return client;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve, reject) => {
      srv.closeAllConnections?.();
      srv.close((err) => (err ? reject(err) : resolve()));
    });
  }

  async request(method: string, path: string, opts: RequestOptions = {}): Promise<TestResponse> {
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const headers = new Headers(opts.headers ?? {});

    // Merge cookie jar + per-request cookies
    const cookiePairs: string[] = [];
    const mergedCookies = new Map(this.cookieJar);
    if (opts.cookies) {
      for (const [k, v] of Object.entries(opts.cookies)) {
        mergedCookies.set(k, v);
      }
    }
    if (!headers.has('Cookie') && mergedCookies.size > 0) {
      for (const [k, v] of mergedCookies.entries()) {
        cookiePairs.push(`${k}=${v}`);
      }
      headers.set('Cookie', cookiePairs.join('; '));
    }

    let body: RequestInit['body'];
    if (opts.json !== undefined) {
      if (!headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
      body = JSON.stringify(opts.json);
    } else if (opts.body !== undefined) {
      if (Buffer.isBuffer(opts.body)) {
        body = new Uint8Array(opts.body);
      } else {
        body = opts.body;
      }
    }

    const res = await fetch(url, {
      method,
      headers,
      body,
      redirect: 'manual',
    });

    const parsedCookies: Record<string, string> = {};
    const setCookies = res.headers.getSetCookie?.() ?? [];
    for (const rawCookie of setCookies) {
      const firstPart = rawCookie.split(';')[0] ?? '';
      const eqIdx = firstPart.indexOf('=');
      if (eqIdx > 0) {
        const name = firstPart.slice(0, eqIdx).trim();
        const val = firstPart.slice(eqIdx + 1).trim();
        parsedCookies[name] = val;
        if (val === '' || /Max-Age=0/i.test(rawCookie)) {
          this.cookieJar.delete(name);
        } else {
          this.cookieJar.set(name, val);
        }
      }
    }

    const arrayBuf = await res.arrayBuffer();
    const rawBuffer = Buffer.from(arrayBuf);
    const rawText = rawBuffer.toString('utf8');

    return {
      status: res.status,
      headers: res.headers,
      rawText,
      rawBuffer,
      cookies: parsedCookies,
      async json<T = Record<string, unknown>>(): Promise<T> {
        return JSON.parse(rawText) as T;
      },
      async text(): Promise<string> {
        return rawText;
      },
      async read(): Promise<Buffer> {
        return rawBuffer;
      },
    };
  }

  get(path: string, opts?: RequestOptions): Promise<TestResponse> {
    return this.request('GET', path, opts);
  }

  post(path: string, opts?: RequestOptions): Promise<TestResponse> {
    return this.request('POST', path, opts);
  }
}
