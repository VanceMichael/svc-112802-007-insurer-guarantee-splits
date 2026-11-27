import { readRecords } from './records.mjs';

const [kind, recordId, ...extra] = process.argv.slice(2);
if (!kind || extra.length) {
  console.error('用法：npm run records -- 资料类型 [记录编号]');
  process.exitCode = 2;
} else {
  try {
    const records = await readRecords(kind);
    const result = recordId ? records.find((record) => record.id === recordId) : records;
    if (result === undefined) {
      throw new Error('没有此编号的记录：' + recordId);
    }
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
