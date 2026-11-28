# 跨境直付担保的分院余额与撤销

跨院直付使用合成患者代号和账单类别，面额为货币最小单位，票据没有可识别人信息。

本仓库在来源资料检索工具之外，提供一个只依赖 Node.js 标准库的直付办理后端：
医院发单、保险核付、网关回执与转院登记围绕同一张担保协作，事件溯源落盘、启动回放恢复。
设计与接口见 [架构说明](docs/architecture.md)。

## 本地运行

运行环境使用 Node.js 22.23.4。程序只使用 Node.js 标准库。

```shell
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test
npm run demo
npm start
npm run records -- charge C1-R
```

- `npm test`：货币换算、共同上限、转院锁定、更正/撤销、网关拒付、复合键、恢复、HTTP 权限等用例
- `npm run demo`：读取 `fixtures/` 五份合成资料，端到端演示 GU-6 的两院直付、转院、更正退款与患者对账
- `npm start`：启动 HTTP 服务（`PORT`、`DIRECTPAY_DATA_DIR` 可覆盖），数据写入 `.data/events.log`

检索命令读取对应来源的合成资料，返回原始 JSON 记录。省略最后一个参数可查看该资料类型的全部记录。

[来源资料字段](docs/records.md)

