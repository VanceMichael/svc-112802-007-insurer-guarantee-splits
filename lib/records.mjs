import { readFile } from 'node:fs/promises';

const fixtures = new URL('../fixtures/', import.meta.url);

export async function readRecords(kind) {
  if (!/^[a-z][a-z0-9-]*$/.test(kind)) {
    throw new TypeError('资料类型只能使用小写字母、数字和连字符');
  }

  let bytes;
  try {
    bytes = await readFile(new URL(kind + '.json', fixtures), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error('没有此类来源资料：' + kind, { cause: error });
    }
    throw error;
  }

  const records = JSON.parse(bytes);
  if (!Array.isArray(records)) {
    throw new Error('资料文件须为记录数组：' + kind);
  }
  return records;
}
