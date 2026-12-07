# 海岛电影展放映事务台

使用 Node.js 22.16+（22.x）、TypeScript 和 SQLite 的本地 HTTP 服务。片目、场馆、售票、核验及对账数据均为业务样例。本服务登记票款凭据、文件摘要和现场操作结果，支付机构、媒体文件传输和播放设备由实际合作方提供。

## 运行

新机器准备依赖时执行 `npm ci`。已经预装依赖的运行环境直接执行 `npm run build`，再用 `npm start` 启动。默认地址为 `127.0.0.1:4173`，默认使用当前目录的 `festival.sqlite`。可设置 `HOST`、`PORT` 和 `FESTIVAL_DB`。`GET /health` 返回当前数据库版本计数，`npm test` 用独立临时目录验证 HTTP 行为，`npm run acceptance` 走完整流程。

私有接口使用 `FESTIVAL_CREDENTIALS` 指向仓库外的 JSON 文件。文件是由 `id`、`role`、`token` 对象构成的数组。角色为 `program`、`venue`、`customer` 或 `finance`，场馆人员和观众的 ID 要分别对应场馆 ID 和观众 ID，token 由运维生成，长度至少 24。测试使用独立的测试凭据。未指定凭据文件时可以从本机浏览公开日程和健康状态，所有私人操作仍须认证。

请求体采用 JSON。私有接口通过 `Authorization: Bearer <token>` 认证；每个 POST 还需要 `Idempotency-Key`。同一人员在同一接口使用相同幂等键和请求体时返回原回执及 `replay: true`；改动请求体会返回冲突。办业务的时点由服务端写入，未来的排期、授权与销售区间用 Unix 毫秒，售票和核票窗口含起点、不含终点。结算日按北京时间，金额用人民币分。

## 入口

| 协作方 | GET | POST |
| --- | --- | --- |
| 公开 | `/health`、`/schedule?from&until&city`、`/inventory?session` | |
| 排片 | `/program/planning?from&until&city`、`/program/rights?film`、`/program/history?subject&after&limit` | `/program/films`、`/program/grants`、`/program/revoke`、`/program/screens`、`/program/blackouts`、`/program/draft`、`/program/publish`、`/program/cancel` |
| 观众登记 | | `/program/customers`、`/program/passes`、`/program/suspend-pass`、`/program/vouchers` |
| 拷贝和值班场馆 | `/venue/materials`、`/venue/readiness?from&until`、`/venue/briefing?from&until` | `/program/copies`（排片）、`/venue/inspect`、`/venue/send`、`/venue/receive`、`/venue/assign`、`/venue/cue`、`/venue/return` |
| 观众 | `/self/order?id`、`/self/queue`、`/self/itinerary?from&until` | `/self/hold`、`/self/release`、`/self/order`、`/self/refund`、`/self/wait`、`/self/withdraw` |
| 现场 | `/venue/doors?session`、`/venue/closeout?day`、`/venue/attendee?customer` | `/venue/scan`、`/venue/offer`、`/venue/expire`、`/venue/finish` |
| 财务 | `/finance/day?site&day`、`/finance/statement?id`、`/finance/reconciliation?site&day`、`/finance/audit`、`/finance/handover?id`、`/finance/handovers` | `/finance/statement`、`/venue/acknowledge`（清单场馆）、`/venue/counts`（现场回执） |
| 代表交接 | `/self/pass?id`、`/self/handover/preview?pass&to`、`/self/handover?id`、`/self/handovers`、`/program/handover?id`、`/program/handovers` | `/self/handover`（负责人申请）、`/self/handover/accept`（新代表接受）、`/self/handover/effect`（生效）、`/self/handover/decide`（逐场保留/退票决定）、`/self/handover/cancel`、`/self/handover/reject`；`/program/handover` 与 `/program/handover/{accept,effect,decide,cancel}` 为服务办别名 |

`src/program` 处理放映权、排期、拷贝交接和准备情况，`src/booking` 处理座位、通证、购票和候补，`src/handover` 处理参展单位代表交接（申请、接受、生效及票与额度改绑），`src/doors` 独立记录入场，`src/accounts` 写入收退款和对账明细。办理写入会在一个 SQLite 事务内同时登记状态、幂等回执和活动记录。无障碍位可以单独使用，陪同位需要与配对无障碍位一同预留。露天场按站席处理并且免费。账目保留现金和消费券补贴两项，已出清单的明细不随现场对账版本改变。

## 行业展映代表交接

行业通证登记给参展单位账户（`/program/passes` 的 `customer`，即单位负责人），`holder` 是指定代表。展期中换代表走同一张交接单的三步，每一步都是带 `Idempotency-Key` 的 POST，且以交接单编号为活动主体，可用 `/program/history?subject=<交接单编号>` 回查全部步骤：

1. **申请**：单位负责人（通证 `customer` 本人，或 `program` 服务办）`POST /self/handover`，体含 `id`、`pass`、`to`（新代表观众编号）。响应即交接总览：`admitted`（原代表已入场的场，真实记录永久保护）、`protected`（距开映不足 30 分钟的快开场票及不可用场，留给原代表）、`transferable`（已购、时间足够远且新代表满足该场 `minimumAge` 的行业场）、`ineligible`（年龄/人员资格不符，默认 `keep`，不会只因通证改名而转票）、`pendingPayment`（通证名下尚在有效期的待付款预留）和 `quota`（`quota/used/promised/remaining/admitted`，`used` 取真实有效订单计数，退款即冲减）。也可先 `GET /self/pass?id=<通证>` 或 `GET /self/handover/preview?pass&to` 查看。
2. **接受**：新代表本人 `POST /self/handover/accept`（服务办可代录）。服务端对所有 `decision:"transfer"` 的票逐场复核年龄、票状态、场次状态和距开映提前量；任一不满足返回 409 `handover_eligibility` 及 `details.items` 明细，申请停留在 `applied`。
3. **生效**：负责人或服务办 `POST /self/handover/effect`。生效前会重新扫描：申请之后、生效之前才付清的预留按已购票自动纳入；复核仍不过则整单回滚（`handover_effect_blocked`）。随后逐票执行：`transfer` 只把票的 `attendee` 改绑新代表，票号、座位、订单与原收款凭据不变（仍按原票入场）；`keep` 保持原代表绑定；`refund` 走与观众退票同一套台账（原付款分录保留不动，追加负数退款分录并冲减通证使用数）。最后把通证 `holder` 改为新代表。

负责人在申请后、接受前可用 `POST /self/handover/decide` 逐场把票改为 `transfer`/`keep`/`refund`（接受中文“转交/保留/退票”等别名）；新代表可 `POST /self/handover/reject`，负责人可 `POST /self/handover/cancel`，终结后该通证可重新申请。同一通证同时只允许一张 `applied/accepted` 交接单；同编号重送走幂等回执，新编号撞进行中单返回 `handover_open`，相同键不同体返回 `key_reused`；并发的申请/接受/生效由 SQLite 写事务串行化，败者得到 `handover_open`、`handover_accepted`、`handover_effective` 等可理解冲突。

交接前后，一份通证对同一场次轮次至多保留一份有效承诺（有效预留或 active 订单），重复占额返回 `same_round_committed`；通证持有人变更后旧代表再用该通证购票会得到 `pass_ineligible`，但其受保护/保留票仍可正常核票。

入口侧：`GET /venue/doors?session=<场>` 的 `bindings` 给出每张票当前 `attendee` 与 `entitlement`（`protected_record` 原代表已看记录、`protected_original` 原代表保留场、`transferred` 转交新场、`refunded_exit` 交接退款作废等）；`GET /venue/attendee?customer=<代表>` 按到场人列出本馆其名下全部票；`POST /venue/scan` 可带 `attendee` 声明到场人，与票当前绑定不符时返回 409 `attendee_mismatch`，不带则保持原核票行为。财务侧 `GET /finance/handover?id=<单>` 返回逐场结算 `settlements`（`payment_unchanged` 或 `refunded_exit`）与全部收退款分录，`GET /finance/handovers` 可按通证列单；`/finance/audit` 增加交接单与同轮承诺唯一性核对。

用于接入和测试的实际请求字段见 `tests/fixture.ts` 和各业务测试；代表交接的完整行为见 `tests/handover.test.ts`。对账登记保留每次现场导出物的编号、版本和回执行，票务账目仍来自服务首次确认的收退款。
