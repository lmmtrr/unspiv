import { untrack } from 'svelte';

const LARGE_LIST = 2000;
const DELAY_MS = 200;

export function deferredFilter(read, write, count) {
  let text = $state(untrack(read));
  let timer = 0;
  const commit = () => {
    clearTimeout(timer);
    timer = 0;
    if (text !== untrack(read)) write(text);
  };
  $effect(() => {
    const committed = read();
    untrack(() => {
      if (!timer) text = committed;
    });
  });
  $effect(() => () => clearTimeout(timer));
  return {
    get text() {
      return text;
    },
    set text(v) {
      text = v;
      clearTimeout(timer);
      timer = 0;
      if (untrack(count) > LARGE_LIST) timer = setTimeout(commit, DELAY_MS);
      else commit();
    },
    commit,
    clear() {
      text = '';
      commit();
    },
  };
}
