import { describe, expect, it } from 'vitest';
import { planRestore, planSync, runInTurns } from './sync.js';

const nameOf = (id: string) => `n-${id}`;
const file = (name: string, id = name) => ({ id, name });

describe('planSync', () => {
  it('uploads what is missing, keeps what is still used, removes the rest and second copies', () => {
    const items = [
      { id: 'a', here: true },
      { id: 'b', here: true },
      { id: 'c', here: false },
    ];
    const remote = [file('n-a', '1'), file('n-a', '2'), file('n-c', '3'), file('n-gone', '4')];
    const plan = planSync(items, remote, nameOf);
    expect(plan.upload).toEqual(['b']);
    expect(plan.kept.map((f) => f.id)).toEqual(['1', '3']);
    expect(plan.remove.map((f) => f.id).sort()).toEqual(['2', '4']);
  });

  it('does nothing when everything is in place', () => {
    expect(planSync([{ id: 'a', here: true }], [file('n-a')], nameOf)).toEqual({ upload: [], kept: [file('n-a')], remove: [] });
  });
});

describe('planRestore', () => {
  it('fetches items whose bytes are missing and whose files exist, in order', () => {
    const items = [
      { id: 'a', here: false, extra: 1 },
      { id: 'b', here: true, extra: 2 },
      { id: 'c', here: false, extra: 3 },
      { id: 'd', here: false, extra: 4 },
    ];
    const out = planRestore(items, [file('n-d', 'D'), file('n-a', 'A'), file('n-a', 'A2')], nameOf);
    expect(out.map(({ item, file }) => [item.id, item.extra, file.id])).toEqual([
      ['a', 1, 'A'],
      ['d', 4, 'D'],
    ]);
  });
});

describe('runInTurns', () => {
  it('runs every item with at most n at once', async () => {
    let running = 0;
    let most = 0;
    const done: number[] = [];
    await runInTurns([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      running++;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 5));
      done.push(n);
      running--;
    });
    expect(done.sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(most).toBe(3);
  });

  it('starts no more after a failure, and throws it once the others finish', async () => {
    const started: number[] = [];
    let finished = 0;
    const run = runInTurns([1, 2, 3, 4, 5, 6], 2, async (n) => {
      started.push(n);
      if (n === 2) throw new Error('two');
      await new Promise((r) => setTimeout(r, 5));
      finished++;
    });
    await expect(run).rejects.toThrow('two');
    expect(started).toEqual([1, 2]);
    expect(finished).toBe(1);
  });

  it('handles no items and odd concurrency', async () => {
    await runInTurns([], 4, async () => {
      throw new Error('never');
    });
    const seen: number[] = [];
    await runInTurns([1, 2], 0, async (n) => {
      seen.push(n);
    });
    expect(seen).toEqual([1, 2]);
  });
});
