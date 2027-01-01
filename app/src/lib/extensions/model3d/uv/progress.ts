type ProgressSink = (percentage: number, statusText: string, subtext: string) => void;

let sink: ProgressSink | null = null;

export const setProgressSink = (next: ProgressSink | null) => {
  sink = next;
};

export const updateProgress = (percentage: number, statusText: string, subtext: string = '') => {
  sink?.(percentage, statusText, subtext);
};

export const hideProgress = () => {};
