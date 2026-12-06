# 现场摄取与交割服务（设计与运行说明）

围绕 [`tools/device.mjs`](../tools/device.mjs) 的本地合成台架，用 Node.js 22 无第三方依赖实现的
现场摄取与双交割服务。它真实连接两种感应头、滚筒码、槽口称重与出口计数器，把不确定的现场
来件关联成物料区与欠证区，按“唯一隔离罩”的两条互斥路径完成检查、罩位安排、磁件更换、
合金去向与玻璃实际接收，并让现场／合金回收／玻璃生产三端在断线时各自登记、联网后幂等合并、
审计实际金属与玻璃归属不重叠。

## 运行

```bash
npm test                 # 原有台架契约测试 + 本服务领域/集成/E2E 测试（17 项）
npm run demo             # 端到端演练：B1 滚筒罩 + B2 出口罩/断线重连，写 reports/demo-report.json
npm run fixture          # 只启动合成台架并在首行公布端口（原有用法）
npm start                # 启动现场 HTTP 服务（带 scenario 台架），端口 8787
node tools/site.mjs --role alloy --port 8801 --data var/alloy   # 独立合金端进程
node tools/site.mjs --role glass --port 8802 --data var/glass   # 独立玻璃端进程
```

`npm run demo` 约 1–3 秒，退出码 0 表示全部不变量通过。演练使用临时/默认目录 `var/demo/`
（三端各自的 `journal.jsonl`），报告默认写到 `reports/demo-report.json`；
可用 `--data-root`、`--report` 改位置。

## 两批演练的对账结论（数字均由 `fixtures/*.json` 参数实时算出）

| 量 | B1 `scenario.json`（罩装滚筒侧） | B2 `batch2.json`（罩装出口侧） |
| --- | --- | --- |
| 出口玻璃盘实收净重 | gross[11,11.2]−皮重2 = **[9.0,9.2]** | [8.5,8.7]−1 = **[7.5,7.7]** |
| 滚筒侧卸出净重 | [6.2,6.6]−1 = **[5.2,5.6]**，保守入账 **5.2** | [3.0,3.4]−0.5 = [2.5,2.9]（本批不走滚筒罩） |
| 独立已验玻璃 | **5**（= glass partial 5） | **4**（= glass partial 4） |
| 前次已确认合金 | **3**（= metal partial 3，计订单进度） | **2**（= metal partial 2） |
| 捕获前释放风险 | [2,6.2]，罩捕获能力 ≥5.5 | [1.5,3.5]，罩捕获 ≥3.0 |
| 下一工位金属界限 | glassMetalMax = 1 | 1.2 |
| 所选罩位结果 | 合金 3+5.2=**8.2 ≥ metal full 8**；玻璃仅独立 5 可签收，出口组 6.2 最坏夹杂挂欠证 | 出口残余最坏夹杂 3.5−3.0=**0.5 ≤ 1.2**；净料保守 7.0，玻璃 4+7=**11 ≥ glass full 10**；合金仅前次 2，本次挂片留凭证去向待再试 |

关键防错都在代码与测试里固化：

- **合金按实际从磁辊取下的净重办理**：只有滚筒侧流程注入侧盘称重（`bin{location:'side'}`）后才产生
  `alloy-recovered` 凭证；端上合金签收必须带 `weighingRef` 或 `priorVerified`，否则 HTTP 409 / 审计违规。
- **玻璃按出口实收中夹杂的最坏量办理**：滚筒罩路径不扣减出口风险上界（B1 残余干净玻璃下界仅 2.8，
  不达交付条件）；出口罩路径按“风险上界 − 罩保守捕获下界”得残余最坏夹杂，且必须 ≤ `glassMetalMax`。
- **同一轮未证位置不能抵扣**：`U-OUTLET-CROSSTURN`（相位从槽口弧内 28/32 跨回绕到弧外 2、
  window[20,22]、lane=outlet）始终列为欠证区；审计禁止任何 `R-COVER*`/出口未证区 lot 记成合金。
- **前次同规格合金不顶替本次挂片**：`R-PRIOR-METAL` 与 `R-HANG` 是不同 region/lot；
  前次库存只计订单进度，本次挂片必须有自己的卸出称重或留存待试凭证。
- **说明可更正、签收不可改**：后来的旧头聚合 pulse 触发 `sorting-explanation` revision 2
  （`supersedes` v1）；领取端 `*-signed-receipt` 按 `receiptId` 做内容哈希，审计检测篡改/重复计数。
- **一个罩不能两边同时用**：`evaluateCover` 同时给出两条互斥路径的完整结果，`placeCover(side)`
  落 `cover-placed` 事实并只执行所选路径；服务不会替当班把同一罩算到两边。

## 模块地图

```
src/
  intervals.mjs      区间算术（保守差/和/覆盖判定），所有质量都是 [lo,hi]
  correlate.mjs     来件关联：pulse/drum/bin/receipt -> 片段、episode、region、欠证区；
                     槽口相位弧 parameters.slot=[lo,hi]（相位码一圈默认 slot[1]+1）
  policy.mjs         evaluateCover() 两罩位互斥方案；buildJointClaim() 联合领取三要素
  audit.mjs          合并台账重放：重叠/容量/凭证/界限/发货/签收不可变/收敛检查
  ledger.mjs         每端独立 append-only JSONL 台账；fact id 幂等 merge；重启回放
  device-bus.mjs     真实客户端：line/binary 分帧、UDP listen、hello/read 代次与 gap、
                     观测去重、advance/inject 控制、业务请求丢 ack 重连+receipts 找回
  site-server.mjs    node:http 站点：/api/ledger /api/audit /api/sync
                     /api/glass/receive /api/alloy/receive /api/shipment
                     （角色校验 + 规则 409）；field 角色挂 /api/field/* 编排路由
  field-service.mjs  现场编排：驱动时钟与来件、说明修订、检查工单、罩流程、换磁件、
                     联合领取、落现场台账
tools/
  device.mjs         既有合成台架（openBench + 协议编解码，被测试与服务复用）
  demo.mjs           两批端到端演练 + 离线/重连 + 报告
  site.mjs           独立站点进程 CLI（field 可带 --fixture 启动台架）
fixtures/
  scenario.json      B1 现场配置与原始来件（既有契约）
  batch2.json        B2 新批次配置与事件（出口罩 + 离线演练）
test/
  device.test.mjs    既有台架协议测试（保持通过）
  domain.test.mjs    纯领域规则与数字不变量（10 项）
  service.test.mjs   真实设备丢件恢复、台账持久化、HTTP 站点工作流、CLI、demo 子进程 E2E（5 项）
```

## 现场协议对接要点

- 五种设备按 fixture 的 `mode` 连接：`old`/`actuator` 为 UTF-8 JSON 换行（line），
  `new`/`counter` 为两字节大端长度前缀（binary），`sensor` 为每报一条 JSON 的 UDP
  （客户端先 `listen` 登记回包地址；本地 socket 绑临时端口，**不能**绑台架端口）。
- 观测信封 `{device,at,boot,seq,kind,body}`；以 `device:boot:seq` 去重。设备重启 `boot+1`、
  `seq` 归零，旧代次 `read` 返回 `gap:true` 且无观测；总线在 boot 不符时用响应里的新 boot 回读。
- 每次 `advance(to)` 后总线对每台设备做 `read(after:0)` 当代次近期回读兜底，广播只作实时通道。
- 非查询业务请求带字符串 `id`；台架去重并在 `receipts` 保留近期 `received`。
  `drop-ack` 会让台架存下来件后直接断连；`DeviceBus.sendDeviceRequest` 捕获断连→重连→
  `read` receipts 按 id 找回（`test/service.test.mjs` 第 1 项真实覆盖）。
- 台架控制口（line）负责 `advance`（推进时钟并播出 `at<=to` 的夹具事件）、
  `inject`（操作员物理观察，如检查结论、侧盘/罩捕获称重、更换磁件、后续旧头观测）、
  `offline/online/restart/drop-ack/commands`。

## 三端分离操作与离线/重连

三个站点各有 `dataDir/journal.jsonl`，事实结构 `{id, origin, seq, atWall, clock, batchId, type, payload}`：

- 现场端（field）联接设备并持有证据/解释/罩决策/联合领取/磁件更换等事实；
- 合金端（alloy）只在有滚筒净重凭证或前次已确认凭证时签收合金，再按签收量发货；
- 玻璃端（glass）按带最坏夹杂 bound 与界限的凭证签收净料组，再发货。
- 同步是 `POST /api/sync {facts}`：接收方按全局唯一 fact id 幂等合并并回传全量；
  `syncPair()` 完成单向交换，多轮两两交换后三端收敛（demo 中断线探测对已关闭端口发起真实同步，
  记录 `ECONNREFUSED`；断线窗口内各端用本地 HTTP API 对**已同步持有的份额**登记签收/发货并落盘）。
- 重连后 `auditFacts` 在合并台账上重放，输出每个批次的 checks、lot 归属、总量与违规；
  demo 要求 B1/B2 审计 `ok`、三端 `converged`、重叠为 0 才以 0 退出。

## 接入新批次

服务本身是库 + HTTP 站点：一个现场台账（`Ledger` role=`field`）可承载多个批次，每个批次用
独立的 `openBench(fixture)` + `FieldService({batchId, params, bench, ledger})` 联接一套新设备，
`npm run demo` 中的 B1/B2 就是两个台架、两个 FieldService 共用同一现场台账的实例：

```js
import { openBench } from './tools/device.mjs';
import { Ledger } from './src/ledger.mjs';
import { FieldService } from './src/field-service.mjs';

const fixture = JSON.parse(await readFile('fixtures/batch2.json', 'utf8'));
const bench = await openBench(fixture);
const ledger = new Ledger('var/field', 'field'); await ledger.load();
const batch = new FieldService({ batchId: 'B2', params: fixture.parameters, bench, ledger });
await batch.start();
await batch.driveTo(22);          // 收齐夹具来件并关联
await batch.initialExplanation();
await batch.recordInspection({ at: 24 });
const evaluation = batch.evaluateCover();   // 两条互斥路径的保守结果
await batch.placeCover('outlet');          // 当班明确选择
await batch.replaceMagnet({});
const claim = await batch.jointClaim();    // 可收量/目前位置/欠证区
```

独立部署时，合金端与玻璃端各跑 `node tools/site.mjs --role alloy|glass --port ... --data ...`，
现场端通过 `POST /api/sync` 分发凭证；端上用 `/api/alloy/receive`、`/api/glass/receive`、
`/api/shipment` 登记真实签收与发货。

## HTTP API（站点）

| 方法路径 | 说明 |
| --- | --- |
| `GET /api/health` | 角色、端口、台账事实数 |
| `GET /api/ledger?batchId=` | 本端台账事实 |
| `GET /api/audit?batchId=` | 归属审计结果 |
| `POST /api/sync` | 日志合并，返回本端全量 |
| `POST /api/glass/receive` | 玻璃端签收 `{batchId,lotId,regionId,mass,receiptId,by,worstMetalBound,metalLimit}`；越界 409 |
| `POST /api/alloy/receive` | 合金端签收；需 `weighingRef` 或 `priorVerified`，出口未证区 409 |
| `POST /api/shipment` | 发货；量不得超过本端该 lot 签收，否则 409 |
| `POST /api/field/advance` `{to}` | 推进台架时钟并回读 |
| `POST /api/field/inspect` | 安排检查工单 |
| `POST /api/field/cover/evaluate` | 两罩位方案与数字 |
| `POST /api/field/cover/place` `{side:'drum'\|'outlet'}` | 执行罩流程（含时钟推进/称重注入） |
| `POST /api/field/magnet/replace` | 更换磁件 |
| `POST /api/field/joint-claim` | 出具联合领取三要素 |

示例：

```bash
npm start                                   # 现场服务在 8787，首行/日志见台架端口
curl -s -X POST 127.0.0.1:8787/api/field/advance -d '{"to":22}' -H 'content-type: application/json'
curl -s -X POST 127.0.0.1:8787/api/field/cover/evaluate
curl -s -X POST 127.0.0.1:8787/api/field/cover/place -d '{"side":"drum"}' -H 'content-type: application/json'
curl -s -X POST 127.0.0.1:8787/api/field/joint-claim
```
