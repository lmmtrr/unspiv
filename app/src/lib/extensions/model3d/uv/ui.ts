import type { AnimationData, PathId } from './types';

export interface UiHost {
  onAnimationsChanged?(clips: Array<{ name: string }>): void;
  onAnimationState?(state: { currentAnimationIndex?: number; animationPlaying?: boolean }): void;
  notify?(message: string, type: string): void;
}

let host: UiHost = {};

export const setUiHost = (h: UiHost) => {
  host = h;
};

export const updateUIState = (props: {
  animationClips?: Array<{ name: string }>;
  currentAnimationIndex?: number;
  currentAnimationData?: AnimationData | null;
  animationPlaying?: boolean;
  [key: string]: unknown;
}) => {
  if (props.animationClips) host.onAnimationsChanged?.(props.animationClips);
  if ('currentAnimationIndex' in props || 'animationPlaying' in props) {
    host.onAnimationState?.({
      currentAnimationIndex: props.currentAnimationIndex,
      animationPlaying: props.animationPlaying,
    });
  }
};

export type { PathId };

export const showNotification = (message: string, type: string = 'error', _duration: number = 5000) => {
  if (host.notify) host.notify(message, type);
  else console.warn(`[model3d] ${message}`);
};
