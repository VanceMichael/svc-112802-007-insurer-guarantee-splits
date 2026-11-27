# 来源资料

每个资料类型对应 `fixtures/` 下同名的 UTF-8 JSON 文件。顶层是记录数组，`id` 是这份来源资料内的行号。
文件中的时间字符串如果含 `Z` 则使用 UTC，其他完整时刻含本地偏移。资料保留各来源分别报告的事实，某个来源版本可能先于另一个来源取得。
不同来源的业务字段按下表对应。空值表示该记录未提供该字段。

| 文件 | 字段说明 |
| --- | --- |
| `guarantee.json` | capMinor 以 policyCurrency 计，shareBp 为允许直付比例万分数，scope 绑定医院与行项目类别 |
| `rate.json` | ratioNumerator/ratioDenominator 是原币最小单位换政策币最小单位的签约比率 |
| `charge.json` | chargeNo 只在发票方范围内唯一，kind 为诊疗或押金，replaces 指同院被更正票据 |
| `gateway.json` | ref 是保险方付款引用，cycle 对应处理批次，confirmed 表示该回执已确定到账 |
| `handoff.json` | approvedAt 是接收院接手时点，depositMinor 用 depositCurrency 表示原院确认收下的押金金额 |
