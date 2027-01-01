import { describe, expect, test } from 'bun:test';
import { applyMotionPartOpacities } from '../src/lib/extensions/live2d/Live2DCommon.js';

function createModel({ curves, values, started = true, pose = null }) {
  const parts = ['PartA', 'PartB', 'PartC'];
  const ids = [...new Set(curves.map(curve => curve.id))];
  const opacities = [1, 1, 1];
  const coreModel = {
    getPartCount: () => parts.length,
    getPartIndex: id => (parts.includes(id) ? parts.indexOf(id) : parts.length),
    getParameterIndex: id => ids.indexOf(id),
    getParameterValueByIndex: index => values[ids[index]],
    setPartOpacityByIndex: (index, opacity) => { opacities[index] = opacity; },
  };
  const entry = { _motion: { _motionData: { curves } }, isStarted: () => started };
  return { opacities, internalModel: { coreModel, pose, motionManager: { queueManager: { _motions: [entry] } } } };
}

describe('applyMotionPartOpacities', () => {
  test('applies only part opacity curves of known parts', () => {
    const { opacities, internalModel } = createModel({
      curves: [{ type: 1, id: 'PartA' }, { type: 2, id: 'PartB' }, { type: 2, id: 'Missing' }],
      values: { PartA: 0, PartB: 0.25, Missing: 0 },
    });
    applyMotionPartOpacities(internalModel);
    expect(opacities).toEqual([1, 0.25, 1]);
  });

  test('leaves parts controlled by a pose alone', () => {
    const { opacities, internalModel } = createModel({
      curves: [{ type: 2, id: 'PartA' }, { type: 2, id: 'PartB' }, { type: 2, id: 'PartC' }],
      values: { PartA: 0, PartB: 0, PartC: 0 },
      pose: { _partGroups: [{ partIndex: 0, link: [{ partIndex: 1 }] }] },
    });
    applyMotionPartOpacities(internalModel);
    expect(opacities).toEqual([1, 1, 0]);
  });

  test('ignores motions that have not started', () => {
    const { opacities, internalModel } = createModel({ curves: [{ type: 2, id: 'PartA' }], values: { PartA: 0 }, started: false });
    applyMotionPartOpacities(internalModel);
    expect(opacities).toEqual([1, 1, 1]);
  });

  test('does nothing without a motion queue', () => {
    expect(() => applyMotionPartOpacities({ coreModel: {}, motionManager: { queueManager: { motions: [] } } })).not.toThrow();
  });
});
