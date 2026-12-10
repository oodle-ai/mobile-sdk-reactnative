import { useSyncExternalStore } from 'react';

// The state of a large app: thousands of records that change while the app
// runs, with figures that the screens derive from all of them.
export type Job = { id: string; customer: string; region: string; status: 'open' | 'active' | 'done'; value: number };

const JOB_COUNT = 5000;
const CHANGED_PER_TICK = 50;
const TICK_MS = 1000;
const STATUSES: Job['status'][] = ['open', 'active', 'done'];

let jobs: Job[] = Array.from({ length: JOB_COUNT }, (_, i) => ({
  id: `JOB-${10000 + i}`,
  customer: `Customer ${i % 400}`,
  region: ['North', 'South', 'East', 'West'][i % 4] as string,
  status: STATUSES[i % 3] as Job['status'],
  value: (i * 7919) % 1000,
}));
let ticks = 0;
let timer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();

function tick() {
  ticks += 1;
  const next = jobs.slice();
  for (let i = 0; i < CHANGED_PER_TICK; i++) {
    const at = (ticks * 131 + i * 97) % next.length;
    const job = next[at] as Job;
    next[at] = { ...job, status: STATUSES[(STATUSES.indexOf(job.status) + 1) % 3] as Job['status'], value: (job.value + 13) % 1000 };
  }
  jobs = next;
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  timer ??= setInterval(tick, TICK_MS);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

export const useJobs = () => useSyncExternalStore(subscribe, () => jobs);

/** The figures of the board: totals by status and the largest open jobs. */
export function summarize(all: Job[]) {
  const totals = { open: 0, active: 0, done: 0 };
  for (const job of all) totals[job.status] += job.value;
  const largest = all
    .filter((j) => j.status === 'open')
    .sort((a, b) => b.value - a.value)
    .slice(0, 5);
  return { totals, largest };
}
