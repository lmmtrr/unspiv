import { beforeEach, expect, test } from 'bun:test';
import { UnitySceneBuilder } from '../src/lib/extensions/model3d/uv/engines/unity/scene_builder.ts';
import { state } from '../src/lib/extensions/model3d/uv/state.ts';

const pointer = (id) => ({ file_id: 0, path_id: id });

function prefab(file, root, parts) {
  const objects = [
    { GameObject: { path_id: `${root}-go`, name: root } },
    { Transform: { path_id: `${root}-t`, m_GameObject: pointer(`${root}-go`), m_Father: pointer('0') } },
  ];
  for (const [name, mesh] of Object.entries(parts)) {
    const id = `${root}-${name}`;
    objects.push(
      { GameObject: { path_id: `${id}-go`, name } },
      { Transform: { path_id: `${id}-t`, m_GameObject: pointer(`${id}-go`), m_Father: pointer(`${root}-t`) } },
      { SkinnedMeshRenderer: { path_id: `${id}-r`, m_GameObject: pointer(`${id}-go`), mesh_path_id: mesh } },
    );
  }
  objects.forEach((o) => (Object.values(o)[0].sourceFileName = file));
  return objects;
}

function classify(files) {
  state.loadedFiles = files;
  const objects = files.flatMap((f) => f.objects);
  const builder = new UnitySceneBuilder(null);
  builder.files = files;
  const lookup = builder.classifyObjects(objects);
  builder.hideDuplicatePrefabs(objects, lookup);
  const { uniqueRenderers, meshBestRendererMap } = builder.identifyUniqueRenderers(objects, lookup);
  const drawn = new Set([...meshBestRendererMap.values()].map((best) => best.renderer));
  return uniqueRenderers.filter((renderer) => drawn.has(renderer));
}

const rootOf = (renderer) => renderer.path_id.split('-')[0];
const shownRoots = (files) => [...new Set(classify(files).filter((r) => r.m_Enabled !== false).map(rootOf))].sort();
const listedParts = (files) => classify(files).map((r) => `${r.m_Enabled === false ? '-' : '+'}${r.path_id.slice(0, -2)}`).sort();

const main = (parts = { body: 'm1' }) => ({ name: 'main', objects: prefab('main', 'main', parts) });
const other = (referenced, parts = { coat: 'm2' }) => ({ name: 'other', objects: prefab('other', 'other', parts), referenced });

beforeEach(() => state.clearState());

test('a prefab of another file is hidden unless the model refers to it', () => {
  expect(shownRoots([main(), other([])])).toEqual(['main']);
  expect(shownRoots([main(), other(['other-coat-go'])])).toEqual(['main', 'other']);
});

test('prefabs stay visible when the references are unknown', () => {
  expect(shownRoots([main(), other(undefined)])).toEqual(['main', 'other']);
});

test('a prefab that holds the mesh of an empty renderer stays visible', () => {
  expect(shownRoots([main({ body: 'm1', coat: '0' }), other([])])).toEqual(['main', 'other']);
  expect(shownRoots([main({ body: '0' }), other([])])).toEqual(['main', 'other']);
});

test('an unrelated prefab is not listed at all', () => {
  expect(listedParts([main(), other([])])).toEqual(['+main-body']);
});

const outfit = (root, material, parts = { body: 'm1', coat: 'm2' }) => {
  const objects = prefab('main', root, parts);
  objects.forEach((o) => o.SkinnedMeshRenderer && (o.SkinnedMeshRenderer.m_Materials = [pointer(material)]));
  return objects;
};

test('the shown variant keeps every mesh and other looks stay complete', () => {
  const file = { name: 'main', objects: [...outfit('bbb', 'red'), ...outfit('aaa', 'blue')] };
  expect(listedParts([file])).toEqual(['+aaa-body', '+aaa-coat', '-bbb-body', '-bbb-coat']);
});

test('a variant that looks the same is dropped', () => {
  const file = { name: 'main', objects: [...outfit('aaa', 'red'), ...outfit('bbb', 'red')] };
  expect(listedParts([file])).toEqual(['+aaa-body', '+aaa-coat']);
});

test('an imported model is dropped when a prefab draws most of it', () => {
  const objects = () => [...outfit('aaa', 'red', { body: 'm1', coat: 'm2', eye: 'm3' }), ...outfit('bbb', 'red', { body: 'm1', coat: 'm2', face: 'm4' })];
  expect(shownRoots([{ name: 'main', objects: objects(), modelFileObjects: ['aaa-go'] }])).toEqual(['bbb']);
  expect(listedParts([{ name: 'main', objects: objects() }]).filter((p) => /eye|face/.test(p))).toEqual(['+aaa-eye', '+bbb-face']);
});

test('variants with the same name are shown in the order the bundle lists them', () => {
  const named = (root, part, material) => {
    const objects = outfit(root, material, { [part]: `mesh-${root}` });
    objects[0].GameObject.name = part;
    return objects;
  };
  const objects = () => [...named('b2', 'body', 'gold'), ...named('b1', 'body', 'plain'), ...named('h1', 'hair', 'plain'), ...named('h2', 'hair', 'gold')];
  expect(shownRoots([{ name: 'main', objects: objects(), bundleObjects: ['h1-go', 'b1-go', 'h2-go', 'b2-go'] }])).toEqual(['b1', 'h1']);
  expect(shownRoots([{ name: 'main', objects: objects(), bundleObjects: ['h2-go', 'b2-go', 'h1-go', 'b1-go'] }])).toEqual(['b2', 'h2']);
});

test('a hidden low detail prefab does not replace the same-named parts of the high detail one', () => {
  const nested = (root, name, parts) => {
    const objects = prefab('main', root, parts);
    objects[0].GameObject.name = 'model';
    const top = [
      { GameObject: { path_id: `${root}-top-go`, name, sourceFileName: 'main' } },
      { Transform: { path_id: `${root}-top-t`, m_GameObject: pointer(`${root}-top-go`), m_Father: pointer('0'), sourceFileName: 'main' } },
    ];
    objects[1].Transform.m_Father = pointer(`${root}-top-t`);
    objects.forEach((o) => o.SkinnedMeshRenderer && (o.SkinnedMeshRenderer.name = o.SkinnedMeshRenderer.path_id.split('-')[1]));
    state.animatorsByGameObjectId.set(`${root}-go`, {});
    return [...top, ...objects];
  };
  const low = nested('low', 'part_low_00', { head: 'm1' });
  const high = nested('high', 'part_high_00', { head: 'm2', eye: 'm3' });
  for (const objects of [[...low, ...high], [...high, ...low]]) {
    expect(listedParts([{ name: 'main', objects }])).toEqual(['+high-eye', '+high-head', '-low-head']);
  }
});

const withRenderers = (objects, change) => {
  objects.forEach((o) => o.SkinnedMeshRenderer && Object.assign(o.SkinnedMeshRenderer, change));
  return objects;
};

test('parts without bones are hidden once a rig in the bundle got its mesh by name', () => {
  const bundle = (linkedByName) => [{
    name: 'main',
    objects: [
      ...withRenderers(outfit('rig', 'red', { body: 'm1', eye: 'm2' }), { bone_path_ids: ['7'], linkedByName }),
      ...withRenderers(outfit('part', 'red', { body: 'm1' }), { bone_path_ids: ['0'] }),
      ...withRenderers(outfit('torn', 'gray', { torn: 'm3' }), { bone_path_ids: ['0'] }),
    ],
  }];
  expect(listedParts(bundle(true))).toEqual(['+rig-body', '+rig-eye', '-torn-torn']);
  expect(listedParts(bundle(undefined))).toEqual(['+rig-body', '+rig-eye', '+torn-torn']);
});

test('of two prefabs that draw the same, the second keeps only its extra hidden parts', () => {
  const hide = (objects, part) => {
    objects.find((o) => o.SkinnedMeshRenderer?.path_id === part).SkinnedMeshRenderer.m_Enabled = false;
    return objects;
  };
  const main = hide(outfit('main', 'red', { body: 'm1', far: 'm2' }), 'main-far-r');
  const show = hide(outfit('show', 'red', { body: 'm1', shy: 'm3' }), 'show-shy-r');
  expect(listedParts([{ name: 'main', objects: [...main, ...show] }])).toEqual(['+main-body', '-main-far', '-show-shy']);
});
