// 站点台账：append-only JSONL 日志 + 内存投影 + 多端合并。
// 三个端（现场 field / 合金回收 alloy / 玻璃生产 glass）各有自己的数据目录，
// 断线时本地写入不依赖对端；重新联网后按全局唯一 fact id 幂等合并。

import { appendFile, mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class Ledger {
  constructor(dataDir, siteId) {
    this.dataDir = dataDir;
    this.siteId = siteId;
    this.journalPath = path.join(dataDir, 'journal.jsonl');
    this.facts = [];
    this.byId = new Map();
    this.seq = 0;
    this._loaded = false;
    this._writeChain = Promise.resolve();
  }

  // 串行化文件追加，避免并发 append 交叉。
  _write(line) {
    this._writeChain = this._writeChain.then(() => appendFile(this.journalPath, line, 'utf8'));
    return this._writeChain;
  }

  async load() {
    await mkdir(this.dataDir, { recursive: true });
    if (existsSync(this.journalPath)) {
      const text = await readFile(this.journalPath, 'utf8');
      for (const line of text.split('\n')) {
        const t = line.trim();
        if (!t) continue;
        const fact = JSON.parse(t);
        if (!this.byId.has(fact.id)) {
          this.facts.push(fact);
          this.byId.set(fact.id, fact);
        }
      }
    }
    this.seq = this.facts.reduce((m, f) => Math.max(m, Number(f.seq ?? 0)), 0);
    this._loaded = true;
    return this;
  }

  // 本地追加一条事实。origin 默认本端；同步进来的事实用 merge。
  async append(type, payload = {}, opts = {}) {
    if (!this._loaded) await this.load();
    this.seq += 1;
    const fact = {
      id: opts.id ?? `${this.siteId}-${String(this.seq).padStart(6, '0')}-${crypto.randomBytes(4).toString('hex')}`,
      origin: opts.origin ?? this.siteId,
      seq: this.seq,
      atWall: new Date().toISOString(),
      clock: opts.clock ?? null,
      batchId: payload.batchId ?? opts.batchId ?? null,
      type,
      payload,
    };
    if (this.byId.has(fact.id)) return this.byId.get(fact.id);
    await this._write(JSON.stringify(fact) + '\n');
    this.facts.push(fact);
    this.byId.set(fact.id, fact);
    return fact;
  }

  // 合并对端日志；只追加未知 id，返回新增条数。幂等。
  async merge(remoteFacts = []) {
    if (!this._loaded) await this.load();
    let added = 0;
    const lines = [];
    for (const fact of remoteFacts) {
      if (!fact?.id || this.byId.has(fact.id)) continue;
      this.byId.set(fact.id, fact);
      this.facts.push(fact);
      lines.push(JSON.stringify(fact));
      added += 1;
    }
    if (lines.length) await this._write(lines.join('\n') + '\n');
    return { added, total: this.facts.length };
  }

  query({ type, batchId, origin } = {}) {
    return this.facts.filter((f) =>
      (!type || f.type === type)
      && (!batchId || f.batchId === batchId)
      && (!origin || f.origin === origin));
  }

  get(id) { return this.byId.get(id) ?? null; }

  snapshot() {
    return { siteId: this.siteId, dataDir: this.dataDir, facts: this.facts };
  }

  static async countFiles(dir) {
    try {
      const st = await stat(dir);
      if (!st.isDirectory()) return [];
      return readdir(dir);
    } catch {
      return [];
    }
  }
}

export function factHash(fact) {
  return crypto.createHash('sha256').update(JSON.stringify({ type: fact.type, payload: fact.payload })).digest('hex').slice(0, 16);
}
