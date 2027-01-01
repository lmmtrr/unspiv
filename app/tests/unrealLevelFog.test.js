import { afterEach, expect, test } from 'bun:test';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { LevelFogPlugin, fogUniforms, setLevelFog } from '../src/lib/extensions/model3d/uv/engines/unreal/level_fog.ts';
import { state } from '../src/lib/extensions/model3d/uv/state.ts';

const layer = (density) => ({ density, falloff: 0.2, height: 1 });
const fog = { layers: [layer(0.03), layer(0)], color: [0.1, 0.2, 0.3], opacity: 0.75, start: 60, cutoff: 1000, glow: [1, 1, 0], glow_exponent: 4, glow_start: 100 };
const sun = /** @type {any} */ ({ kind: 'directional', direction: [0, -1, 0] });

afterEach(() => {
  state.levelFogEnabled = true;
});

test('fog glows towards the sun and only when there is one', () => {
  const lit = fogUniforms(/** @type {any} */ (fog), [sun]);
  expect(lit.fogSun[1]).toBe(1);
  expect(lit.fogGlow).toEqual([1, 1, 0, 4]);
  expect(lit.fogTone).toEqual([0.1, 0.2, 0.3, 0.25]);
  expect(fogUniforms(/** @type {any} */ (fog), []).fogGlow.slice(0, 3)).toEqual([0, 0, 0]);
});

test('the setting turns the fog off and on', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const plugin = new LevelFogPlugin(new StandardMaterial('hill', scene), fogUniforms(/** @type {any} */ (fog), [sun]));
  const isOn = () => {
    const defines = /** @type {any} */ ({});
    plugin.prepareDefines(defines);
    return defines.UNREAL_LEVEL_FOG;
  };
  expect(isOn()).toBe(true);
  setLevelFog([scene], false);
  expect(isOn()).toBe(false);
  scene.dispose();
  engine.dispose();
});
