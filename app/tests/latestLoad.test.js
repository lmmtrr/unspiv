import { expect, test } from 'bun:test';
import { LatestLoad } from '../src/lib/extensions/model3d/latestLoad';

const setup = () => {
  const loads = new LatestLoad();
  const bars = { opened: 0, closed: 0 };
  const started = [];
  const finish = {};
  let newest = 0;
  const select = (name) => {
    const request = ++newest;
    const showBar = () => {
      bars.opened++;
      return { end: () => bars.closed++ };
    };
    return loads.run(() => request === newest, showBar, () => {
      started.push(name);
      return new Promise((resolve, reject) => (finish[name] = { resolve: () => resolve(name), reject }));
    });
  };
  return { select, bars, started, finish };
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('only the last animation chosen during a load is loaded after it, under one bar', async () => {
  const { select, bars, started, finish } = setup();
  const first = select('a');
  await settle();
  const rest = [select('b'), select('c')];
  await settle();
  expect(started).toEqual(['a']);
  expect(bars).toEqual({ opened: 1, closed: 0 });
  finish.a.resolve();
  await settle();
  expect(started).toEqual(['a', 'c']);
  expect(bars).toEqual({ opened: 1, closed: 0 });
  finish.c.resolve();
  expect(await Promise.all([first, ...rest])).toEqual(['a', undefined, 'c']);
  expect(bars).toEqual({ opened: 1, closed: 1 });
});

test('a failed load does not block the next one', async () => {
  const { select, bars, finish } = setup();
  const failed = select('a').catch((e) => e.message);
  await settle();
  finish.a.reject(new Error('broken'));
  expect(await failed).toBe('broken');
  const next = select('b');
  await settle();
  finish.b.resolve();
  expect(await next).toBe('b');
  expect(bars).toEqual({ opened: 2, closed: 2 });
});
