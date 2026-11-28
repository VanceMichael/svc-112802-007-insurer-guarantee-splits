import { mkdir, appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * 极简 JSONL 事件存储：每次状态变化追加一条不可变事件，
 * 启动时按顺序回放重建投影。两院同号票据靠事件里的复合键区分，
 * 回放后依旧不会互相抵消。
 */
export class EventStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = join(dataDir, 'events.log');
    this.sequence = 0;
  }

  async start() {
    await mkdir(this.dataDir, { recursive: true });
  }

  async append(type, data) {
    this.sequence += 1;
    const event = {
      eventId: `E${String(this.sequence).padStart(8, '0')}`,
      type,
      at: new Date().toISOString(),
      data,
    };
    await appendFile(this.file, JSON.stringify(event) + '\n', 'utf8');
    return event;
  }

  async readAll() {
    let text;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    if (!text.trim()) return [];
    return text.split('\n').filter(Boolean).map((line, index) => {
      try {
        return JSON.parse(line);
      } catch (error) {
        throw new Error(`事件日志第 ${index + 1} 行不是合法 JSON`, { cause: error });
      }
    });
  }
}
