import { randomHex } from './util';

interface Task {
  status: 'running' | 'stopped';
  exitstatus: string;
  createdAt: number;
}

/**
 * Tasks no formato do Proxmox (UPID). As operacoes do runner sao sincronas: quando a resposta sai,
 * a task ja terminou. A API do DeepLook continua fazendo o polling normal de /tasks/{upid}/status.
 */
export class Tasks {
  private readonly tasks = new Map<string, Task>();

  create(exitstatus = 'OK'): string {
    const upid = `UPID:qemu:${Date.now().toString(16)}:${randomHex(4)}:qmoperation:${randomHex(4)}:root@pam:`;
    this.tasks.set(upid, { status: 'stopped', exitstatus, createdAt: Date.now() });
    this.prune();
    return upid;
  }

  status(upid: string): { status: string; exitstatus?: string } | null {
    const task = this.tasks.get(upid);
    if (!task) return null;
    return { status: task.status, ...(task.exitstatus ? { exitstatus: task.exitstatus } : {}) };
  }

  private prune(): void {
    const cutoff = Date.now() - 10 * 60_000;
    for (const [upid, task] of this.tasks) {
      if (task.createdAt < cutoff) this.tasks.delete(upid);
    }
  }
}
