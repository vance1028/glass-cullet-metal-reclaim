// 站点 HTTP 服务：每个端（field/alloy/glass）一个进程或一个实例，
// 各自持有持久台账，暴露台账查询、日志同步与本端实际签收/发货操作。
// 无第三方依赖，仅用 node:http。

import { createServer } from 'node:http';
import { Ledger } from './ledger.mjs';
import { auditFacts, convergenceReport } from './audit.mjs';

const MAX_BODY = 1024 * 1024;

export class SiteServer {
  /**
   * @param {object} opts
   * @param {'field'|'alloy'|'glass'} opts.role
   * @param {string} opts.dataDir
   * @param {number} [opts.port=0]
   * @param {Ledger} [opts.ledger]
   * @param {object} [opts.field] field 角色的现场编排器（tools/service.mjs 注入）
   * @param {(msg:string)=>void} [opts.log]
   */
  constructor({ role, dataDir, port = 0, ledger, field = null, log = () => {} }) {
    this.role = role;
    this.dataDir = dataDir;
    this.portOpt = port;
    this.ledger = ledger ?? new Ledger(dataDir, role);
    this.field = field;
    this.log = log;
    this.server = null;
    this.port = null;
  }

  async start() {
    await this.ledger.load();
    this.server = createServer((req, res) => this._handle(req, res));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.portOpt, '127.0.0.1', () => {
        this.port = this.server.address().port;
        resolve();
      });
    });
    return this;
  }

  async close() {
    await new Promise((resolve) => this.server?.close(() => resolve()));
  }

  get url() { return `http://127.0.0.1:${this.port}`; }

  _json(res, status, body) {
    const bytes = Buffer.from(JSON.stringify(body), 'utf8');
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': bytes.length });
    res.end(bytes);
  }

  // 子处理返回 {status, body} 或直接 body。
  _reply(res, result) {
    if (result && typeof result === 'object' && 'status' in result && 'body' in result) {
      return this._json(res, result.status, result.body);
    }
    return this._json(res, 200, result);
  }

  async _readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) { reject(new Error('报文过大')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(e); }
      });
      req.on('error', reject);
    });
  }

  async _handle(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    try {
      if (req.method === 'GET' && path === '/api/health') {
        return this._json(res, 200, { ok: true, role: this.role, siteId: this.ledger.siteId, port: this.port, facts: this.ledger.facts.length });
      }
      if (req.method === 'GET' && path === '/api/ledger') {
        const batchId = url.searchParams.get('batchId') ?? undefined;
        return this._json(res, 200, { siteId: this.ledger.siteId, facts: this.ledger.query({ batchId }) });
      }
      if (req.method === 'GET' && path === '/api/audit') {
        const batchId = url.searchParams.get('batchId') ?? undefined;
        return this._json(res, 200, auditFacts(this.ledger.facts, { batchId }));
      }
      if (req.method === 'POST' && path === '/api/sync') {
        const body = await this._readBody(req);
        const merged = await this.ledger.merge(Array.isArray(body.facts) ? body.facts : []);
        return this._json(res, 200, { ok: true, merged, facts: this.ledger.facts });
      }
      if (req.method === 'POST' && path === '/api/operate') {
        const body = await this._readBody(req);
        return this._reply(res, await this._operate(body));
      }
      if (req.method === 'POST' && path === '/api/glass/receive') {
        const body = await this._readBody(req);
        return this._reply(res, await this._signReceipt('glass', body));
      }
      if (req.method === 'POST' && path === '/api/alloy/receive') {
        const body = await this._readBody(req);
        return this._reply(res, await this._signReceipt('alloy', body));
      }
      if (req.method === 'POST' && path === '/api/shipment') {
        const body = await this._readBody(req);
        return this._reply(res, await this._ship(body));
      }
      // 现场编排器 HTTP 路由（仅 field 角色且注入了 FieldService）。
      if (this.role === 'field' && path.startsWith('/api/field/') && this.field) {
        return await this._fieldRoute(req, res, path);
      }
      return this._json(res, 404, { ok: false, error: 'not-found', path });
    } catch (err) {
      this.log?.(`[site ${this.role}] ${req.method} ${path} failed: ${err.message}`);
      return this._json(res, 400, { ok: false, error: err.message });
    }
  }

  async _fieldRoute(req, res, path) {
    const body = req.method === 'POST' ? await this._readBody(req) : {};
    const f = this.field;
    const routes = {
      '/api/field/state': () => f.snapshot(),
      '/api/field/advance': () => f.driveTo(body.to),
      '/api/field/inspect': () => f.recordInspection(body),
      '/api/field/cover/evaluate': () => f.evaluateCover(),
      '/api/field/cover/place': () => f.placeCover(body.side, body),
      '/api/field/magnet/replace': () => f.replaceMagnet(body),
      '/api/field/joint-claim': () => f.jointClaim(),
      '/api/field/ingest': () => f.ingestNow(),
    };
    const handler = routes[path];
    if (!handler) return this._json(res, 404, { ok: false, error: 'unknown field route' });
    const result = await handler();
    return this._json(res, 200, { ok: true, result });
  }

  // 端上实际签收：这是领取端真正的事实，写入本端持久台账。
  async _signReceipt(side, body) {
    if (this.role !== side) {
      return { status: 409, body: { ok: false, error: `role-mismatch: ${this.role} 不能登记 ${side} 签收` } };
    }
    const { batchId, lotId, regionId, mass, receiptId, by, basis = '', weighingRef = null, priorVerified = false } = body;
    if (!batchId || !lotId || !(Number(mass) > 0)) {
      return { status: 400, body: { ok: false, error: '缺少 batchId/lotId 或 mass 非法' } };
    }
    if (side === 'alloy') {
      const fromUnverifiedOutlet = String(regionId ?? '').startsWith('R-COVER') || body.fromOutletZone === true;
      if (fromUnverifiedOutlet) {
        return { status: 409, body: { ok: false, error: 'RULE_VIOLATION: 出口未证区物料不能办理合金实收' } };
      }
      if (!weighingRef && !priorVerified) {
        return { status: 409, body: { ok: false, error: 'RULE_VIOLATION: 合金签收必须有滚筒实际净重凭证或前次已确认凭证' } };
      }
    }
    if (side === 'glass' && body.metalLimit != null && body.worstMetalBound != null && body.worstMetalBound > body.metalLimit + 1e-9) {
      return { status: 409, body: { ok: false, error: 'RULE_VIOLATION: 玻璃夹杂最坏量超过下一工位界限' } };
    }
    const type = side === 'glass' ? 'glass-signed-receipt' : 'alloy-signed-receipt';
    const fact = await this.ledger.append(type, {
      batchId, lotId, regionId: regionId ?? null, mass: Math.round(mass * 1000) / 1000,
      receiptId: receiptId ?? `RCP-${side.toUpperCase()}-${Date.now()}`,
      by: by ?? `${this.role}-operator`, basis, weighingRef, priorVerified,
      worstMetalBound: body.worstMetalBound ?? null, metalLimit: body.metalLimit ?? null,
      signedAtWall: new Date().toISOString(),
    }, { clock: body.clock ?? null });
    return { status: 200, body: { ok: true, fact, audit: auditFacts(this.ledger.facts, { batchId }) } };
  }

  async _ship(body) {
    if (!['glass', 'alloy'].includes(this.role)) {
      return { status: 409, body: { ok: false, error: `role-mismatch: ${this.role} 不办理发货` } };
    }
    const { batchId, lotId, mass, destination, shipmentId, by } = body;
    if (!batchId || !lotId || !(Number(mass) > 0)) return { status: 400, body: { ok: false, error: '缺少 batchId/lotId/mass' } };
    // 发货量不得超过本端台账中该 lot 的签收量（离线也依据已持份额）。
    const received = this.ledger.facts
      .filter((f) => f.batchId === batchId && ['glass-signed-receipt', 'alloy-signed-receipt'].includes(f.type)
        && (f.payload.lotId === lotId || f.payload.receiptId === lotId))
      .reduce((s, f) => s + (f.payload.mass ?? 0), 0);
    if (mass > received + 1e-6) {
      return { status: 409, body: { ok: false, error: `RULE_VIOLATION: 发货 ${mass} 超过本端已签收 ${received}（离线只能按已有份额发货）` } };
    }
    const fact = await this.ledger.append('shipment', {
      batchId, lotId, mass: Math.round(mass * 1000) / 1000, destination: destination ?? null,
      shipmentId: shipmentId ?? `SHP-${this.role.toUpperCase()}-${Date.now()}`, by: by ?? `${this.role}-operator`,
      shippedAtWall: new Date().toISOString(),
    });
    return { status: 200, body: { ok: true, fact } };
  }

  async _operate(body) {
    if (body.action === 'sync-status') return { ok: true, role: this.role, ...convergenceReport([this.ledger]) };
    return this._dispatchOperate(body);
  }

  async _dispatchOperate(body) {
    if (body.action === 'sign-glass') return this._signReceipt('glass', body);
    if (body.action === 'sign-alloy') return this._signReceipt('alloy', body);
    if (body.action === 'ship') return this._ship(body);
    throw new Error(`未知操作 ${body.action}`);
  }
}

// 便捷同步：把 a 的日志 POST 到 b 的 /api/sync，再把 b 回传的全量合并进 a。
export async function syncPair(clientServer, peerUrl, { fetchImpl = globalThis.fetch } = {}) {
  const res = await fetchImpl(`${peerUrl.replace(/\/$/, '')}/api/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ facts: clientServer.ledger.facts }),
  });
  if (!res.ok) throw new Error(`sync ${peerUrl} failed: HTTP ${res.status}`);
  const data = await res.json();
  const merged = await clientServer.ledger.merge(data.facts ?? []);
  return { peer: peerUrl, remoteMerged: data.merged, localMerged: merged };
}
