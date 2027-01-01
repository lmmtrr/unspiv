import { UguiRenderer } from './UguiRenderer.js';

function isUguiScene(scene) {
  const ext = scene.mainExt ?? '';
  return (scene.name === 'meta' && (ext === '.json' || ext.includes('meta.json'))) || ext.includes('meta.json');
}

export default {
  id: 'spive.ugui',

  activate(context, spive) {
    context.subscriptions.add(
      spive.renderers.registerProvider({
        id: 'ugui',
        order: 10,
        canHandle: isUguiScene,
        create: (isExport) => new UguiRenderer(isExport),
      })
    );
  },
};
