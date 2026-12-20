import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { DaytraceStore } from '../store/db.js';

// Events and workstreams already live in SQLite. Preserve pending archives
// separately so clearing the transcript cache cannot destroy an offline write.
export class ArchiveOutbox {
  private dir: string;
  constructor(store: DaytraceStore, cache: string) {
    const home = store.dbPath === ':memory:' ? cache : path.dirname(store.dbPath);
    this.dir = path.join(home, 'outbox');
  }

  file(id: string) {
    return path.join(this.dir, createHash('sha256').update(id).digest('hex') + '.json.gz');
  }

  preserve(id: string, source: string) {
    if (!fs.existsSync(source)) return;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const dest = this.file(id);
    const temp = dest + '.' + randomUUID();
    try {
      fs.copyFileSync(source, temp);
      fs.chmodSync(temp, 0o600);
      fs.renameSync(temp, dest);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  remove(id: string) {
    fs.rmSync(this.file(id), { force: true });
  }
}
