<script>
  import { spive } from '../../workbench/api.js';
  import { layoutAim, startAimDrag } from './aimGizmo.js';
  import { hasModifier, isViewerPoint } from './transformInput.js';
  import { activeTool, isAimTool } from './viewTool.svelte.js';

  const { model } = spive;
  const PIVOT_MARGIN_PX = 70;
  const COLORS = { x: '#ff5a5a', y: '#7ddb4a', z: '#4a9dff' };
  const tool = $derived.by(() => {
    if (!model.initialized || model.processing || model.propertiesVersion < 0) return null;
    const id = activeTool(model.renderer);
    return isAimTool(id) ? id : null;
  });
  let shape = $state.raw(null);
  let hovered = $state(null);
  let dragged = $state.raw(null);
  let drag = null;
  let key = '';

  const path = (lines) => lines.map((points) => `M${points.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join('L')}`).join('');

  function viewOf(renderer) {
    const view = renderer.aimView();
    if (!view) return null;
    const rect = renderer.getCanvas().getBoundingClientRect();
    return {
      eye: view.eye,
      project: (point) => {
        const at = view.project(point);
        return at && [at[0] + rect.left, at[1] + rect.top];
      },
      ray: (x, y) => view.ray(x - rect.left, y - rect.top),
      surface: (x, y) => renderer.aimSurface(x - rect.left, y - rect.top),
      contains: (x, y) => isViewerPoint(x - PIVOT_MARGIN_PX, y + PIVOT_MARGIN_PX) && x < window.innerWidth - PIVOT_MARGIN_PX && y > PIVOT_MARGIN_PX,
    };
  }

  function follow() {
    if (!drag?.at || drag.renderer !== model.renderer) return;
    const next = drag.move(...drag.at);
    drag.at = null;
    if (!next) return;
    drag.moved = true;
    drag.renderer.setAim(tool, next);
  }

  function redraw() {
    follow();
    const { renderer } = model;
    const view = renderer && viewOf(renderer);
    const aim = view && renderer.getAim(tool);
    const next = aim ? layoutAim(aim, view, drag?.grip ?? null) : null;
    const nextKey = JSON.stringify([next?.head, next?.target, next?.arrows, next?.beam.circle[0]?.[0], next?.disc[0]?.[0], next?.guide]);
    if (nextKey === key) return;
    key = nextKey;
    shape = next;
  }

  $effect(() => {
    const id = tool;
    const { renderer } = model;
    if (!id || !renderer) return;
    renderer.setAimOn(id, true);
    let frame = requestAnimationFrame(function step() {
      redraw();
      frame = requestAnimationFrame(step);
    });
    return () => {
      cancelAnimationFrame(frame);
      renderer.setAimOn(id, false);
      drag = null;
      dragged = null;
      hovered = null;
      key = '';
      shape = null;
    };
  });

  function begin(e, kind, id = '') {
    if (e.button !== 0 || hasModifier(e)) return;
    const { renderer } = model;
    const view = viewOf(renderer);
    const aim = view && renderer.getAim(tool);
    const move = aim && startAimDrag(kind, id, aim, view, e.clientX, e.clientY);
    if (!move) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const grip = kind === 'target' ? null : layoutAim(aim, view).grip;
    drag = { move, grip, aim, renderer, pointer: e.pointerId, at: null, placed: renderer.isAimPlaced(tool), moved: false };
    dragged = kind + id;
  }

  function slide(e) {
    if (drag?.pointer === e.pointerId) drag.at = [e.clientX, e.clientY];
  }

  function finish(e) {
    if (!drag || drag.pointer !== e.pointerId) return;
    follow();
    drag = null;
    dragged = null;
  }

  function cancel(e) {
    if (e.key !== 'Escape' || !drag) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (drag.moved && drag.renderer === model.renderer) {
      if (drag.placed) drag.renderer.setAim(tool, drag.aim);
      else drag.renderer.resetAim(tool);
    }
    drag = null;
    dragged = null;
  }

  const measured = $derived(/^(move|free)/.test(dragged ?? hovered ?? ''));
  const signed = (value) => `${value < 0 ? '-' : '+'}${Math.abs(value).toFixed(2)}`;
  const stateOf = (name) => (dragged ? (dragged === name ? 'hot' : 'faded') : hovered === name ? 'hot' : '');
</script>

<svelte:window onkeydowncapture={cancel} onpointermove={slide} onpointerup={finish} onpointercancel={finish} />

{#snippet handle(name, kind, id, cursor, color, body)}
  <g
    class={['handle', stateOf(name)]}
    role="presentation"
    style:cursor={dragged ? 'grabbing' : cursor}
    style:color={color}
    onpointerenter={() => (hovered = name)}
    onpointerleave={() => (hovered = null)}
    onpointerdown={(e) => begin(e, kind, id)}
  >
    {@render body()}
  </g>
{/snippet}

{#if tool && shape}
  <svg class="aim-overlay">
    <g class="beam">
      <path class="back" d={path([...shape.beam.edges, ...shape.beam.circle])} />
      <path d={path(shape.beam.edges)} opacity="0.45" />
      <path d={path(shape.beam.circle)} />
      {#if shape.beam.center}<path d={path([shape.beam.center])} stroke-dasharray="5 5" />{/if}
    </g>
    <g class={['guide', measured && 'measured']}>
      {#if shape.guide.floor}<path class="floor" d={`${path([shape.guide.floor])}Z`} />{/if}
      {#each shape.guide.edges as edge (edge.id)}
        <g style:color={COLORS[edge.id]}>
          {#if edge.twin}<path class="line" d={path([edge.twin])} opacity="0.4" stroke-dasharray="4 5" />{/if}
          <path class="back" d={path([edge.main])} />
          <path class="line" d={path([edge.main])} />
        </g>
      {/each}
    </g>
    {#each shape.rings as ring (ring.id)}
      {#snippet body()}
        <path class="grab" d={path(ring.lines)} />
        <path class="back" d={path(ring.lines)} />
        <path class="line" d={path(ring.lines)} />
      {/snippet}
      {@render handle(`turn${ring.id}`, 'turn', ring.id, 'grab', COLORS[ring.id], body)}
    {/each}
    {#each shape.arrows as arrow (arrow.id)}
      {const angle = $derived((Math.atan2(arrow.tip[1] - shape.head[1], arrow.tip[0] - shape.head[0]) * 180) / Math.PI)}
      {#snippet body()}
        <path class="grab" d={path([[shape.head, arrow.tip]])} />
        <path class="back" d={path([[shape.head, arrow.tip]])} />
        <path class="line" d={path([[shape.head, arrow.tip]])} />
        <path class="tip" d="M12 0L-4 -6.5L-4 6.5Z" transform={`translate(${arrow.tip[0]} ${arrow.tip[1]}) rotate(${angle})`} />
      {/snippet}
      {@render handle(`move${arrow.id}`, 'move', arrow.id, 'grab', COLORS[arrow.id], body)}
    {/each}
    {#if shape.head}
      {#snippet body()}
        <circle class="hit" cx={shape.head[0]} cy={shape.head[1]} r="15" />
        <path class="disc" d={path(shape.disc)} />
        <circle class="dot" cx={shape.head[0]} cy={shape.head[1]} r="4.5" />
      {/snippet}
      {@render handle('free', 'free', '', 'move', '#fff', body)}
    {/if}
    {#if shape.target}
      {#snippet body()}
        <circle class="hit" cx={shape.target[0]} cy={shape.target[1]} r="17" />
        <circle class="back" cx={shape.target[0]} cy={shape.target[1]} r="9" />
        <circle class="line" cx={shape.target[0]} cy={shape.target[1]} r="9" />
        <circle class="dot" cx={shape.target[0]} cy={shape.target[1]} r="3" />
      {/snippet}
      {@render handle('target', 'target', '', 'move', '#ffc83d', body)}
    {/if}
    {#if measured}
      {#each shape.guide.edges as { id, value, main: [a, b] } (id)}
        <text x={(a[0] + b[0]) / 2 + 8} y={(a[1] + b[1]) / 2 - 6} fill={COLORS[id]}>{id.toUpperCase()} {signed(value)}</text>
      {/each}
    {/if}
  </svg>
{/if}

<style>
  .aim-overlay {
    position: fixed;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    z-index: 1;
    pointer-events: none;
  }

  path,
  circle {
    fill: none;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  .beam path {
    stroke: #bfe4ff;
    stroke-width: 1.2;
  }

  .beam .back,
  .back {
    stroke: #0007;
    stroke-width: 4.5;
  }

  .beam .back {
    stroke-width: 2.6;
    opacity: 0.5;
  }

  .guide {
    opacity: 0.45;
  }

  .guide.measured {
    opacity: 1;
  }

  .floor {
    fill: #fff2;
  }

  text {
    font-size: 13px;
    font-weight: 600;
    stroke: #000b;
    stroke-width: 3;
    paint-order: stroke;
    user-select: none;
  }

  .handle {
    touch-action: none;
  }

  .grab {
    stroke: transparent;
    stroke-width: 14;
    pointer-events: stroke;
  }

  .hit {
    fill: transparent;
    pointer-events: fill;
  }

  .line {
    stroke: currentColor;
    stroke-width: 2.2;
  }

  .tip,
  .dot {
    fill: currentColor;
    stroke: #0007;
    stroke-width: 1;
  }

  .tip {
    pointer-events: fill;
  }

  .disc {
    fill: #bfe4ff66;
    stroke: #fff;
    stroke-width: 1.5;
  }

  .hot {
    color: #ffe95c !important;
  }

  .hot .line {
    stroke-width: 3.4;
  }

  .faded {
    opacity: 0.3;
  }
</style>
