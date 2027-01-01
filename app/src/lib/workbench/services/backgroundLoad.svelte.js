const SHOW_DELAY_MS = 300;

export const backgroundLoad = $state({ tasks: [] });

let lastId = 0;

export function trackBackgroundLoad(label) {
  const id = ++lastId;
  const state = { id, label, ratio: null };
  const shown = () => backgroundLoad.tasks.find((task) => task.id === id);
  const timer = setTimeout(() => backgroundLoad.tasks.push({ ...state }), SHOW_DELAY_MS);
  return {
    update(ratio, nextLabel = state.label) {
      const isSame = nextLabel === state.label;
      state.ratio = ratio === null ? null : Math.max((isSame && state.ratio) || 0, ratio);
      state.label = nextLabel;
      const task = shown();
      if (task) Object.assign(task, state);
    },
    end() {
      clearTimeout(timer);
      backgroundLoad.tasks = backgroundLoad.tasks.filter((task) => task.id !== id);
    },
  };
}
