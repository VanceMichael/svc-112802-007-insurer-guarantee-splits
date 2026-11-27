# 跨境直付担保的分院余额与撤销

跨院直付使用合成患者代号和账单类别，面额为货币最小单位，票据没有可识别人信息。

## 本地运行

运行环境使用 Node.js 22.23.4。程序只使用 Node.js 标准库。

```shell
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test
npm run records -- charge C1-R
```

检索命令读取对应来源的合成资料，返回原始 JSON 记录。省略最后一个参数可查看该资料类型的全部记录。

[来源资料字段](docs/records.md)
