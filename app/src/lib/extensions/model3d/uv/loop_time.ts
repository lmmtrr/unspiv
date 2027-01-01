import type { AnimationData } from "./types";

type Looping = Pick<AnimationData, "maxFrame" | "loopFrame">;

export const loopedFrame = (frame: number, { maxFrame, loopFrame = 0 }: Looping): number =>
  frame < maxFrame ? frame : loopFrame + ((frame - loopFrame) % (maxFrame - loopFrame));

export const phaseOf = (clip: AnimationData): number => {
  const rate = clip.frameRate || 24;
  const length = clip.maxFrame / rate;
  const time = clip.accumulatedTime ?? 0;
  return length <= 0 ? 0 : time === length ? length : loopedFrame(time * rate, clip) / rate;
};
