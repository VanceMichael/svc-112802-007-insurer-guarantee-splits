# 直付担保后端：领域模型与接口说明

本服务只使用 Node.js 标准库，采用 **事件溯源（JSONL 事件日志 + 内存投影）**：
每个业务动作先校验、再向 `events.log` 追加不可变事件，启动时按顺序回放重建全部状态。
所有命令经同一串行队列执行，并行账单不可能用出两份同一余额。

## 1. 核心不变量

| 主题 | 规则 |
| --- | --- |
| 金额 | 一律以货币最小单位的**整数**记账；换算中间值允许小数，结果按四舍五入（半数向上）回整数 |
| 汇率 | 严格按“原币 / 政策币 / 服务发生日”取签约比率；当日无汇率则挂 **待核价责任**，绝不用前一日汇率代替 |
| 比例 | `shareBp` 为万分数（8000 = 80%），逐行四舍五入；共同上限在多行之间分配时用最大余数法，总和一分不差 |
| 适用条件 | 只有担保 `scope` 内的医院与类别、且服务日不晚于 `validTo` 的行项目可被覆盖；不符条件的票据可受理但保险覆盖为 0，全额患者自付 |
| 行项目身份 | 复合键 `billFrom#chargeNo`。两院恰好同号（H1#180、H2#180）永不互相抵消，退款回执复合键不匹配直接拒绝 |
| 占用公式 | 单行占用 = `max(0, 当前承诺 − 血脉到款) + 待真实退回`；总占用 = 有效保留额 + 各行占用 + 休眠票据待退款 |
| 转院 | 转院批准后原院不能新增保留额/新服务票据；转出前合规保留且实际发生的费用、已核付未到款仍占用担保；确定用不到的原院保留额在登记转院时释放 |
| 更正/撤销 | 未结先修正承诺；有款已到则把“已到款 − 新承诺”记为**应向付款方退回**，真实退回回执到达前该金额仍冻结，接收院不可用 |
| 网关 | 回执先 `processing` 后补 `confirmed` 到账或 `rejected` 拒付；重试复用保险方付款引用，引用与票据/方向绑定，错配即 409 |
| 押金 | 押金与保险代付分账：押金只能冲患者自付，冲抵额不得超过自付义务，不可能既抵自付又算保险支付 |
| 部分直付 | 共同上限不足时受理票据并预警，保险方核付时按硬占用夹紧，确认部分直付，其余患者单独应付 |

### 硬占用 vs 软估算

- **硬占用**：有效保留额、已核付承诺（扣到款）、待真实退款——核付夹紧共同上限时只看这些。
- **软估算**：已提交未核付行按汇率与比例算出的估算覆盖额——用于超支预警与额度去向披露，不提前锁死额度，避免一张未核定的票挤掉后续合规票据。

## 2. 事件类型

`guarantee.registered`、`rate.registered`、
`reservation.held` / `reservation.priced` / `reservation.released` / `reservation.consumed`、
`line.billed` / `line.priced` / `line.superseded` / `line.voided` / `line.adjudicated`、
`gateway.receipt`、`handoff.registered`、
`deposit.received` / `deposit.applied` / `deposit.application-reversed` / `deposit.refunded`。

更正票据时，旧票到款作为“血脉到款”带到新票；押金冲抵关系也随血脉迁移，不重复不丢失。

## 3. HTTP 接口

所有请求带头 `x-actor-role`（`insurer` / `desk` / `hospital` / `patient`）与
`x-actor-id`（医院角色时即医院代号）。错误统一为
`{ "error": { "code", "message", "details" } }`。

| 方法与路径 | 角色 | 说明 |
| --- | --- | --- |
| `POST /api/guarantees` | insurer | 登记担保（机构 scope、类别比例、币种、有效期、共同上限） |
| `POST /api/rates` | insurer | 登记币对+发生日签约汇率 |
| `POST /api/adjudications` | insurer | 逐行核付；超共同上限自动夹紧为部分直付 |
| `POST /api/gateway/receipts` | insurer | 网关回执：处理中/到账/拒付/退款，`ref` 幂等 |
| `GET  /api/ledger?guaranteeId=` | insurer, desk | 一张担保的完整额度去向 |
| `POST /api/reprice` | insurer, desk | 后补汇率后对待核价保留额/票据补核价 |
| `POST /api/handoffs` | desk | 转院登记，自动释放原院确定不用的保留额 |
| `POST /api/deposits` | desk, hospital | 登记患者押金 |
| `POST /api/deposits/apply` | desk, hospital | 押金冲抵自付（双重占用拦截） |
| `POST /api/deposits/refund` | desk, hospital | 押金退回患者 |
| `POST /api/reservations` | hospital | 申请保留额度（身份强制绑定调用医院） |
| `POST /api/reservations/release` | hospital | 释放保留额 |
| `POST /api/bills` | hospital | 提交逐行账单；`replaces` 发起更正 |
| `POST /api/bills/void` | hospital | 撤销票据 |
| `GET  /api/hospital/guarantees?guaranteeId=` | hospital | 本院可用直付额与担保一般限制，**只含本院行项目** |
| `GET  /api/patient/statement?guaranteeId=` | patient | 押金/自付/保险代付冲抵与待办状态 |

### 典型核付夹紧示例

担保上限 50000、两张各应覆盖 40000 的并行票据：先核付的票得 40000，
第二张核付请求 40000 时只剩 10000 硬额度，返回
`adjudicatedPolicyMinor=10000, clampedByCap=true, partialDirectPay=true, selfPayPolicyMinor=30000`。

## 4. 账本字段（`/api/ledger` 的 occupancy）

- `heldReservationsMinor`：有效保留额
- `lineOccupancyMinor`：有效票据占用（未核付为软估算，已核付为承诺减到款，含待退款）
- `totalOccupiedMinor` / `availableMinor` / `overCapMinor`
- `adjudicatedUnpaidMinor`：已核付未到款
- `billedAwaitingAdjudicationMinor`：已发生待核付（软估算）
- `refundsAwaitingReturnMinor`：待真实退回（含已撤销/被更正票据）
- `realizedPaidMinor`：已兑现
- `inFlightReceiptMinor` / `rejectedReceiptMinor`：处理中 / 已拒付回执（披露项，不重复计入占用）
- `pendingPricingLiability`：缺签约汇率的票据与保留额清单

## 5. 运行

```shell
npm test          # node:test 全部用例
npm run demo      # 用 fixtures/ 合成资料跑完整端到端链路
npm start         # 启动 HTTP 服务（PORT、DIRECTPAY_DATA_DIR 可覆盖）
```
