import { afterEach, expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { LevelLightPlugin, MAX_LEVEL_LIGHTS, lightingFor, setLevelLights } from '../src/lib/extensions/model3d/uv/engines/unreal/level_light.ts';
import { SHADER_STYLES } from '../src/lib/extensions/model3d/uv/shader_style.ts';
import { state } from '../src/lib/extensions/model3d/uv/state.ts';

const light = (kind, more = {}) => ({ kind, position: [1, 2, 3], direction: [0, -1, 0], color: [1, 1, 1], range: kind === 'directional' || kind === 'sky' ? 0 : 2, exponent: 0, cone: [0, 0], channels: 1, sky: null, ...more });

afterEach(() => {
  state.levelLightsEnabled = true;
  state.shaderStyle = 'original';
});

test('a mesh is lit only by lights that share a channel with it', () => {
  const lights = [light('directional'), light('point', { channels: 2 }), light('spot', { channels: 3, cone: [0.5, 4] })];
  expect(lightingFor(lights).count).toBe(2);
  expect(lightingFor(lights, 2).count).toBe(2);
  expect(lightingFor(lights, 3).count).toBe(3);
  expect(lightingFor(lights, 4).count).toBe(0);
});

test('vectors say what kind of light they are', () => {
  const { vectors } = lightingFor([light('directional'), light('spot', { cone: [0.5, 4], exponent: 8 })]);
  expect([...vectors.levelPosition.slice(0, 8)]).toEqual([1, 2, 3, 0, 1, 2, 3, 1]);
  expect([...vectors.levelDirection.slice(4, 8)]).toEqual([0, -1, 0, 1]);
  expect([...vectors.levelColor.slice(4, 8)]).toEqual([1, 1, 1, 8]);
  expect([...vectors.levelFalloff.slice(0, 8)]).toEqual([0, 0, 0, 0, 0.25, 0.5, 4, 0]);
});

test('the sun is kept when there are more lights than slots', () => {
  const lamps = Array.from({ length: MAX_LEVEL_LIGHTS + 4 }, (_, i) => light('point', { color: [i, i, i] }));
  const { count, vectors } = lightingFor([...lamps, light('directional')]);
  expect(count).toBe(MAX_LEVEL_LIGHTS);
  expect(vectors.levelPosition[3]).toBe(0);
  expect(vectors.levelColor[4]).toBe(MAX_LEVEL_LIGHTS + 3);
});

test('sky lights reach every channel and a level without one is not black in the shade', () => {
  const sky = light('sky', { color: [0.5, 1, 2], sky: { up: [1, 1, 1], side: [0.5, 0.5, 0.5], down: [0, 0, 0] } });
  expect(lightingFor([sky], 2).sky).toEqual({ levelUp: [0.5, 1, 2], levelSide: [0.25, 0.5, 1], levelDown: [0, 0, 0] });
  expect(lightingFor([light('directional')]).sky.levelDown.every((v) => v > 0)).toBe(true);
});

test('the setting turns the lights off and every shader style keeps them', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const plugin = new LevelLightPlugin(new StandardMaterial('wall', scene), lightingFor([light('directional')]));
  const isOn = () => {
    const defines = /** @type {any} */ ({});
    plugin.prepareDefines(defines);
    return defines.UNREAL_LEVEL_LIGHT;
  };
  expect(isOn()).toBe(true);
  setLevelLights([scene], false);
  expect(isOn()).toBe(false);
  setLevelLights([scene], true);
  for (const style of SHADER_STYLES) {
    state.shaderStyle = style;
    expect(isOn()).toBe(true);
  }
  scene.dispose();
  engine.dispose();
});
