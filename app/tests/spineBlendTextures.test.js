import { describe, expect, test } from 'bun:test';
import { applyBlendTextures, blendTextureFiles, parseBlendTextureSpec } from '../src/lib/extensions/spine/blendTextures.js';

const spine = { BlendMode: { Normal: 0, Additive: 1, Multiply: 2, Screen: 3 } };

function makeTexture(name) {
  return { name, filters: null, setFilters(min, mag) { this.filters = [min, mag]; } };
}

function makeRegion(page) {
  const region = { page, texture: page.texture, u: 0.25 };
  region.renderObject = region;
  return region;
}

function makeSkeletonData(blendModes, attachments) {
  const entries = attachments.map(([slotIndex, attachment]) => ({ slotIndex, attachment }));
  return {
    slots: blendModes.map((blendMode) => ({ blendMode })),
    skins: [{ getAttachments: () => entries }]
  };
}

const gl = { UNPACK_PREMULTIPLY_ALPHA_WEBGL: 1, pixelStorei() {} };

describe('spine blend mode textures', () => {
  test('parses the sidecar', () => {
    const spec = parseBlendTextureSpec(spine, JSON.stringify({ multiply: { 'a.png': 'a (2).png' }, screen: {}, bogus: { 'a.png': 'x.png' } }));
    expect(Array.from(spec.keys())).toEqual([2]);
    expect(spec.get(2).get('a.png')).toBe('a (2).png');
    expect(blendTextureFiles(spec)).toEqual(['a (2).png']);
    expect(parseBlendTextureSpec(spine, '{}')).toBeNull();
    expect(parseBlendTextureSpec(spine, 'not json')).toBeNull();
  });

  test('swaps only regions of slots with the mapped blend mode', async () => {
    const pageTexture = makeTexture('page');
    const page = { name: 'a.png', texture: pageTexture };
    const other = { name: 'b.png', texture: makeTexture('other') };
    const normal = { region: makeRegion(page) };
    const multiply = { region: makeRegion(page) };
    const multiplyOtherPage = { region: makeRegion(other) };
    const sequenced = { sequence: { regions: [makeRegion(page), makeRegion(page)] } };
    const skeletonData = makeSkeletonData([0, 2, 2, 2], [[0, normal], [1, multiply], [2, multiplyOtherPage], [3, sequenced]]);
    const alt = makeTexture('alt');
    const spec = parseBlendTextureSpec(spine, JSON.stringify({ multiply: { 'a.png': 'a (2).png' } }));
    const result = await applyBlendTextures({ gl, skeletonData, spec, textures: new Map([['a (2).png', alt]]), alphaMode: 'pma', filter: 9729 });
    expect(normal.region.texture).toBe(pageTexture);
    expect(multiply.region.texture).toBe(alt);
    expect(multiply.region.page.texture).toBe(alt);
    expect(multiply.region.renderObject.texture).toBe(alt);
    expect(multiply.region.page.name).toBe('a.png');
    expect(multiply.region.u).toBe(0.25);
    expect(page.texture).toBe(pageTexture);
    expect(multiplyOtherPage.region.page).toBe(other);
    expect(sequenced.sequence.regions.every((r) => r.texture === alt)).toBe(true);
    expect(result.pages.get(alt)).toBe(page);
    expect(alt.filters).toEqual([9729, 9729]);
  });

  test('returns null without textures', async () => {
    const spec = parseBlendTextureSpec(spine, JSON.stringify({ multiply: { 'a.png': 'a (2).png' } }));
    expect(await applyBlendTextures({ gl, skeletonData: makeSkeletonData([], []), spec, textures: new Map(), alphaMode: 'pma', filter: 0 })).toBeNull();
  });
});

describe('premultiplied output shader', () => {
  test('injects the uniform and the final premultiply into the stock fragment shader', async () => {
    const { withPmaOutput, PMA_OUTPUT_UNIFORM } = await import('../src/lib/extensions/spine/SpineCommon.js');
    const fs = '\n\tprecision mediump float;\n\tvoid main () {\n\t\tgl_FragColor = vec4(1.0);\n\t}\n\t';
    const out = withPmaOutput(fs);
    expect(out.indexOf(`uniform float ${PMA_OUTPUT_UNIFORM};`)).toBeLessThan(out.indexOf('void main'));
    expect(out).toContain(`gl_FragColor.rgb *= mix(1.0, gl_FragColor.a, ${PMA_OUTPUT_UNIFORM});\n}`);
    expect(withPmaOutput('no shader')).toBeNull();
  });
});
