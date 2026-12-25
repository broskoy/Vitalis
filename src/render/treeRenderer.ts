import { select, type Selection } from 'd3-selection';
import { easeBackOut, easeCubicInOut, easeCubicOut } from 'd3-ease';
import type { TreeProvider } from '../data/types';
import { displayParent, type View, type ViewNode } from '../layout/view';
import { displayName, layoutView, type Role } from '../layout/radial';

/**
 * SVG renderer. A re-center plays as a short timeline instead of one big blend:
 *
 *   1. Nodes that leave the view fade out where they are (they don't move).
 *   2. At the same time, nodes that stay slide to their new place, interpolated
 *      in POLAR coordinates (θ, r) so branches swing around the circle.
 *   3. Then new nodes grow, generation by generation: the branch line draws out
 *      of its parent, the dot pops in at its tip, the label fades in last.
 *
 * Only elements whose state changes in a frame are touched in that frame, and
 * during phase 3 nothing moves, so link paths are only re-measured, not reshaped.
 */

// Timeline (ms).
/** Leaving nodes fade out in place. */
const FADE = 300;
/** Staying nodes slide to their new place. */
const SLIDE = 700;
/** One new branch: the line draws, the dot pops, the label fades in. */
const GROW = 450;
/** Delay between successive generations of new branches... */
const STAGGER = 220;
/** ...squeezed so the last generation starts at most this long after the first. */
const MAX_GROW_SPREAD = 900;
/** When nothing slides (e.g. a jump via the URL), growth starts this soon. */
const GROW_AFTER_FADE = 200;
/** A new up node (after going up) starts growing this far into the slide. */
const SLOT_GROW_AT = 350;

const TAU = Math.PI * 2;
/** How far (px) from a dot the pointer may land and still pick it. */
const PICK_REACH_MOUSE = 16;
const PICK_REACH_TOUCH = 28;
/** Within this distance a dot wins even over a label under the pointer. */
const DOT_PRIORITY = 12;
/** Mask that cuts the up arrow out of the parent node. */
const UP_CUT = 'vitalis-up-cut';

interface Press {
  key: string | null;
  x: number;
  y: number;
  fired: boolean;
  timer: number;
}

/** Ring nodes that can't be focused (species tips, "+N more"): drawn greyed out. */
const isInert = (d: { role: Role; node: ViewNode }) =>
  d.role === 'ring' && (d.node.isTip || d.node.kind === 'more');

/** Animated per-node state. */
interface Vis {
  th: number; // angle, clockwise from 12 o'clock
  r: number; // radius
  o: number; // overall opacity
  size: number; // circle radius
  lab: number; // radial label opacity
  ct: number; // center title opacity
  at: number; // how much of the up arrow is cut out of the dot (parent slot)
  ld: number; // how much of the link to the parent is drawn, 0–1
}

type Anim = { start: number; end: number; primed?: boolean; done?: boolean; edgeAt?: number } & (
  | { kind: 'slide'; from: Vis; to: Vis; shortest: boolean }
  | { kind: 'fade'; from: Vis }
  | { kind: 'grow'; to: Vis; root: boolean }
);

interface Item {
  key: string;
  node: ViewNode;
  role: Role;
  parentKey: string | null;
  label: string | null;
  exiting: boolean;
  /** Link drawn as a straight line (the center ↔ parent-slot link, before or after). */
  straight: boolean;
}

interface NodeEls {
  g: SVGGElement;
  dot: SVGCircleElement;
  plug: SVGCircleElement;
  label: SVGTextElement;
  title: SVGTextElement;
}

export interface RendererEvents {
  onTap(key: string, pointerType: string): void;
  onLongPress(key: string): void;
  onHover(key: string | null, x: number, y: number): void;
  onBackground(): void;
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const wrapDelta = (d: number) => ((((d + Math.PI) % TAU) + TAU) % TAU) - Math.PI;
const normAngle = (th: number) => ((th % TAU) + TAU) % TAU;
const px = (th: number, r: number) => r * Math.sin(th);
const py = (th: number, r: number) => -r * Math.cos(th);

/** Numbers written to the DOM are rounded: shorter strings, and unchanged values are skipped. */
const r2 = (x: number) => String(Math.round(x * 100) / 100);

/** Last value written per element/attribute, so unchanged attributes are not rewritten. */
const written = new WeakMap<Element, Map<string, string | null>>();
function set(el: Element, name: string, value: string | null) {
  let m = written.get(el);
  if (!m) written.set(el, (m = new Map()));
  if (m.get(name) === value) return;
  m.set(name, value);
  if (value === null) el.removeAttribute(name);
  else el.setAttribute(name, value);
}

/** Progress of a growing branch's line, from the branch's local time l (0–1). */
const lineAt = (l: number) => easeCubicOut(clamp01(l / 0.55));

/** Radial "step" link: arc at the parent's radius, then a radial segment out to the child. */
function stepPath(pth: number, pr: number, cth: number, cr: number): { d: string; len: number } {
  const x0 = px(cth, pr), y0 = py(cth, pr);
  const x1 = px(cth, cr), y1 = py(cth, cr);
  if (pr < 0.5) return { d: `M${r2(x0)},${r2(y0)}L${r2(x1)},${r2(y1)}`, len: Math.abs(cr - pr) };
  const d = cth - pth;
  const large = Math.abs(d) > Math.PI ? 1 : 0;
  const sweep = d > 0 ? 1 : 0;
  return {
    d: `M${r2(px(pth, pr))},${r2(py(pth, pr))}A${r2(pr)},${r2(pr)} 0 ${large} ${sweep} ${r2(x0)},${r2(y0)}L${r2(x1)},${r2(y1)}`,
    len: pr * Math.abs(d) + Math.abs(cr - pr),
  };
}

/** Straight link from the child out to the edge of the parent's dot (center → parent slot). */
function straightPath(p: Vis, c: Vis): { d: string; len: number } {
  const x0 = px(c.th, c.r), y0 = py(c.th, c.r);
  const x1 = px(p.th, p.r), y1 = py(p.th, p.r);
  const dist = Math.hypot(x1 - x0, y1 - y0);
  const len = Math.max(0, dist - p.size);
  const k = dist > 0 ? len / dist : 0;
  return { d: `M${r2(x0)},${r2(y0)}L${r2(x0 + (x1 - x0) * k)},${r2(y0 + (y1 - y0) * k)}`, len };
}

export class TreeRenderer {
  private svg: Selection<SVGSVGElement, unknown, null, undefined>;
  private stage: Selection<SVGGElement, unknown, null, undefined>;
  private linkLayer: Selection<SVGGElement, unknown, null, undefined>;
  private nodeLayer: Selection<SVGGElement, unknown, null, undefined>;

  private cur = new Map<string, Vis>();
  private items = new Map<string, Item>();
  private anims = new Map<string, Anim>();
  /** Parent state at the moment a node started leaving, so its link stays put. */
  private frozen = new Map<string, Vis>();
  private nodeEls = new Map<string, NodeEls>();
  private linkEls = new Map<string, SVGPathElement>();
  private view: View | null = null;
  private raf = 0;
  private width = 0;
  private height = 0;

  private press: Press | null = null;
  private hoverKey: string | null = null;

  constructor(
    el: SVGSVGElement,
    private provider: TreeProvider,
    private events: RendererEvents,
  ) {
    this.svg = select(el);
    // The arrow is a real cut-out (black in the mask), drawn in the dot's own
    // bounding box so it scales with the dot.
    const mask = this.svg.append('defs').append('mask').attr('id', UP_CUT).attr('maskContentUnits', 'objectBoundingBox');
    mask.append('rect').attr('width', 1).attr('height', 1).attr('fill', 'white');
    mask
      .append('path')
      .attr('d', 'M0.28,0.6L0.5,0.38L0.72,0.6')
      .attr('fill', 'none')
      .attr('stroke', 'black')
      .attr('stroke-width', 0.13)
      .attr('stroke-linecap', 'round')
      .attr('stroke-linejoin', 'round');
    this.stage = this.svg.append('g');
    this.linkLayer = this.stage.append('g').attr('class', 'links');
    this.nodeLayer = this.stage.append('g').attr('class', 'nodes');
    this.bindEvents();
  }

  resize(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.svg.attr('width', width).attr('height', height);
    this.stage.attr('transform', `translate(${width / 2},${height / 2})`);
    if (this.view) this.show(this.view, false);
  }

  private geometry() {
    const m = Math.min(this.width, this.height);
    const margin = Math.max(56, Math.min(130, m * 0.2));
    return { outer: Math.max(60, m / 2 - margin), margin };
  }

  show(view: View, animate: boolean) {
    this.hoverKey = null;
    this.view = view;
    const { outer, margin } = this.geometry();
    const layout = layoutView(view, outer, margin);
    const beyond = outer + margin * 1.2;

    const target = new Map<string, Vis>();
    for (const [key, pn] of layout.nodes) {
      target.set(key, {
        th: pn.theta,
        r: pn.r,
        o: 1,
        size: pn.size,
        lab: pn.label ? 1 : 0,
        ct: pn.role === 'center' ? 1 : 0,
        at: pn.role === 'slot' ? 1 : 0,
        ld: pn.parentKey ? 1 : 0,
      });
    }

    const oldItems = this.items;
    const items = new Map<string, Item>();
    for (const [key, pn] of layout.nodes) {
      items.set(key, {
        key,
        node: pn.node,
        role: pn.role,
        parentKey: pn.parentKey,
        label: pn.label,
        exiting: false,
        straight: pn.role === 'center' || (animate && oldItems.get(key)?.role === 'center'),
      });
    }
    cancelAnimationFrame(this.raf);

    if (!animate) {
      this.items = items;
      this.cur = new Map(target);
      this.anims.clear();
      this.frozen.clear();
      this.join(false);
      this.draw(null);
      return;
    }

    // A node counts as already on screen if any of it is visible (an
    // interrupted transition may have left it half grown or half faded).
    const onScreen = (v: Vis | undefined) => !!v && v.o > 0.05 && (v.size > 0.5 || v.ld > 0.05);
    const kept = new Set<string>();
    for (const key of target.keys()) if (onScreen(this.cur.get(key))) kept.add(key);

    const parentOf = (key: string): string | null =>
      key.endsWith('::more') ? key.slice(0, -6) : displayParent(this.provider, key);
    const centerLineage = new Set<string>();
    for (let k: string | null = view.center.key; k; k = parentOf(k)) centerLineage.add(k);

    const anims = new Map<string, Anim>();

    // 1. Leaving nodes fade out in place; ancestors of the new center leave upward instead.
    let anyExit = false;
    for (const [key, from] of this.cur) {
      if (target.has(key)) continue;
      const old = oldItems.get(key);
      if (!old || !onScreen(from)) continue;
      anyExit = true;
      items.set(key, { ...old, exiting: true });
      if (centerLineage.has(key)) {
        const f = { ...from };
        if (f.r < 0.5) f.th = 0;
        const to = { ...f, th: 0, r: beyond, o: 0, lab: 0, ct: 0 };
        anims.set(key, { kind: 'slide', from: f, to, shortest: true, start: 0, end: SLIDE });
      } else {
        const p = old.parentKey ? this.cur.get(old.parentKey) : undefined;
        if (p && !this.frozen.has(key)) this.frozen.set(key, { ...p });
        anims.set(key, { kind: 'fade', from, start: 0, end: FADE });
      }
    }
    for (const key of [...this.frozen.keys()]) if (!items.get(key)?.exiting) this.frozen.delete(key);

    // 2. Staying nodes slide.
    for (const key of kept) {
      const f = { ...this.cur.get(key)! };
      const t = { ...target.get(key)! };
      if (f.r < 0.5) f.th = t.th; // leaving the center: go straight out
      if (t.r < 0.5) t.th = f.th; // arriving at the center: go straight in
      const shortest = oldItems.get(key)?.role === 'slot' || items.get(key)!.role === 'slot';
      anims.set(key, { kind: 'slide', from: f, to: t, shortest, start: 0, end: SLIDE });
    }

    // 3. New nodes grow out of their parent, one generation after another.
    // The parent slot grows out of the center; a new center just pops in.
    const growParent = (key: string): string | null => {
      const it = items.get(key)!;
      return it.role === 'ring' ? it.parentKey : it.role === 'slot' ? view.center.key : null;
    };
    const stages = new Map<string, number>();
    const stageOf = (key: string): number => {
      let s = stages.get(key);
      if (s === undefined) {
        const gp = growParent(key);
        s = !gp || kept.has(gp) ? 0 : stageOf(gp) + 1;
        stages.set(key, s);
      }
      return s;
    };
    let lastStage = 0;
    for (const key of target.keys()) if (!kept.has(key)) lastStage = Math.max(lastStage, stageOf(key));
    const growStart = kept.size ? SLIDE : anyExit ? GROW_AFTER_FADE : 0;
    const stagger = lastStage ? Math.min(STAGGER, MAX_GROW_SPREAD / lastStage) : 0;
    // A new parent slot grows already during the slide (out of the moving
    // center), so the up node is there to tap again soon when going up twice.
    const growAt = (key: string) =>
      items.get(key)!.role === 'slot' && kept.has(view.center.key)
        ? Math.min(growStart, SLOT_GROW_AT)
        : growStart + stageOf(key) * stagger;
    for (const [key, to] of target) {
      if (kept.has(key)) continue;
      const start = growAt(key);
      anims.set(key, { kind: 'grow', to, root: items.get(key)!.role === 'center', start, end: start + GROW });
    }

    // The center ↔ slot line belongs to the center but grows with whichever end is new.
    const c = view.center.key;
    const s = view.parentSlot?.key;
    if (s && !(kept.has(c) && kept.has(s))) {
      const a = anims.get(c)!;
      a.edgeAt = kept.has(s) ? growAt(c) : growAt(s);
      a.end = Math.max(a.end, a.edgeAt + GROW);
    }

    this.items = items;
    this.anims = anims;
    this.join(true);

    const t0 = performance.now();
    const frame = (now: number) => {
      if (this.tick(now - t0)) {
        this.raf = requestAnimationFrame(frame);
        return;
      }
      // Done: drop what left, settle link shapes and label texts.
      for (const [key, it] of this.items) {
        if (it.exiting) {
          this.items.delete(key);
          this.cur.delete(key);
        } else {
          it.straight = it.role === 'center';
        }
      }
      this.anims.clear();
      this.frozen.clear();
      this.join(false);
      this.draw(null);
    };
    this.raf = requestAnimationFrame(frame);
  }

  /** State of an animated node at elapsed time `el` (ms). */
  private valueAt(a: Anim, el: number): Vis {
    let v: Vis;
    if (a.kind === 'fade') {
      v = { ...a.from, o: a.from.o * (1 - clamp01(el / FADE)) };
    } else if (a.kind === 'slide') {
      const e = easeCubicInOut(clamp01(el / SLIDE));
      const { from: f, to: t } = a;
      v = {
        th: a.shortest ? f.th + wrapDelta(t.th - f.th) * e : lerp(f.th, t.th, e),
        r: lerp(f.r, t.r, e),
        o: lerp(f.o, t.o, e),
        size: lerp(f.size, t.size, e),
        lab: lerp(f.lab, t.lab, e),
        ct: lerp(f.ct, t.ct, e),
        at: lerp(f.at, t.at, e),
        ld: lerp(f.ld, t.ld, e),
      };
    } else {
      // Branch: line first, then the dot pops at its tip, then the label.
      // Root (a brand-new center): the dot pops right away.
      const l = (el - a.start) / GROW;
      const pop = clamp01((l - (a.root ? 0 : 0.45)) / 0.35);
      const text = clamp01((l - (a.root ? 0.25 : 0.6)) / 0.4);
      v = {
        ...a.to,
        size: a.to.size * easeBackOut(pop),
        lab: a.to.lab * text,
        ct: a.to.ct * text,
        ld: a.root ? 0 : a.to.ld * lineAt(l),
      };
    }
    if (a.edgeAt !== undefined) v.ld = lineAt((el - a.edgeAt) / GROW);
    v.th = normAngle(v.th);
    return v;
  }

  /** Advance to elapsed time `el`, redrawing only what changed. Returns false when finished. */
  private tick(el: number): boolean {
    const dirty = new Set<string>();
    let running = false;
    for (const [key, a] of this.anims) {
      if (a.done) continue;
      running = true;
      // Nodes waiting to grow are drawn once (hidden), then left alone until their turn.
      if (a.primed && el < a.start) continue;
      this.cur.set(key, this.valueAt(a, el));
      dirty.add(key);
      a.primed = true;
      if (el >= a.end) a.done = true;
    }
    this.draw(dirty);
    return running;
  }

  /** Keyed D3 join: create/remove DOM for items. Runs once per view change, not per frame. */
  private join(animating: boolean) {
    const items = [...this.items.values()];
    const hoverKey = this.hoverKey;

    this.linkEls.clear();
    const linkEls = this.linkEls;
    this.linkLayer
      .selectAll<SVGPathElement, Item>('path')
      .data(items.filter((d) => d.parentKey), (d) => d.key)
      .join('path')
      .attr('class', (d) => `link ${d.node.kind}`)
      .each(function (d) {
        linkEls.set(d.key, this);
      });

    this.nodeEls.clear();
    const nodeEls = this.nodeEls;
    this.nodeLayer
      .selectAll<SVGGElement, Item>('g.node')
      .data(items, (d) => d.key)
      .join((enter) => {
        const g = enter.append('g').attr('class', 'node');
        g.append('circle').attr('class', 'dot');
        // Covers the up-arrow cut-out while it fades in or out.
        g.append('circle').attr('class', 'plug');
        g.append('text').attr('class', 'label').attr('dy', '0.32em');
        g.append('text').attr('class', 'title center-title').attr('y', 26).attr('text-anchor', 'middle');
        return g;
      })
      .attr('class', (d) =>
        [
          'node',
          d.role,
          d.node.kind,
          isInert(d) ? 'inert' : '',
          d.key === hoverKey ? 'hovered' : '',
          d.exiting ? 'exiting' : '',
        ].join(' '),
      )
      .each(function (d) {
        const [dot, plug, label, title] = this.children as unknown as [
          SVGCircleElement,
          SVGCircleElement,
          SVGTextElement,
          SVGTextElement,
        ];
        nodeEls.set(d.key, { g: this, dot, plug, label, title });
        // While animating, a label or title that is going away keeps its old
        // text so it can fade out; it is cleared once the transition ends.
        if (d.label) label.textContent = d.label;
        else if (!animating) label.textContent = '';
        const t = d.role === 'center' && d.node.name ? displayName(d.node) : null;
        if (t) title.textContent = t;
        else if (!animating) title.textContent = '';
      });
  }

  /** Write the current state of the given nodes (null = all) to the DOM. */
  private draw(dirty: Set<string> | null) {
    const cur = this.cur;

    for (const [key, path] of this.linkEls) {
      const it = this.items.get(key);
      if (!it?.parentKey) continue;
      if (dirty && !dirty.has(key) && !dirty.has(it.parentKey)) continue;
      const c = cur.get(key);
      const p = this.frozen.get(key) ?? cur.get(it.parentKey);
      if (!c || !p || c.ld < 0.001 || c.o < 0.001) {
        set(path, 'd', null);
        continue;
      }
      const { d, len } = it.straight ? straightPath(p, c) : stepPath(p.th, p.r, c.th, c.r);
      set(path, 'd', d);
      if (it.node.kind === 'more') {
        // Already dashed: fade in instead of drawing.
        set(path, 'opacity', r2(c.o * c.ld));
      } else {
        set(path, 'opacity', r2(c.o));
        set(path, 'stroke-dasharray', c.ld < 0.999 ? `${r2(len * c.ld)} ${r2(len + 1)}` : null);
      }
    }

    for (const [key, els] of this.nodeEls) {
      if (dirty && !dirty.has(key)) continue;
      const v = cur.get(key);
      if (!v) continue;
      const { g, dot, plug, label, title } = els;
      set(g, 'transform', `translate(${r2(px(v.th, v.r))},${r2(py(v.th, v.r))})`);
      set(g, 'opacity', r2(v.o));
      const size = r2(Math.max(0, v.size));
      set(dot, 'r', size);

      // Up-arrow cut-out (parent slot). While it fades, a plug of the dot's
      // colour covers the hole with the remaining opacity.
      set(dot, 'mask', v.at > 0.01 ? `url(#${UP_CUT})` : null);
      const fading = v.at > 0.01 && v.at < 0.99;
      set(plug, 'display', fading ? null : 'none');
      if (fading) {
        set(plug, 'r', size);
        set(plug, 'opacity', r2(1 - v.at));
      }

      // Radial label, flipped on the left half so it never reads upside down.
      // Hidden labels keep their last geometry until they show again.
      set(label, 'opacity', r2(v.lab));
      if (v.lab > 0) {
        const deg = (v.th * 180) / Math.PI - 90;
        const flip = normAngle(v.th) > Math.PI;
        const off = v.size + 4;
        set(label, 'transform', `rotate(${r2(flip ? deg + 180 : deg)})`);
        set(label, 'x', r2(flip ? -off : off));
        set(label, 'text-anchor', flip ? 'end' : 'start');
      }

      set(title, 'opacity', r2(v.ct));
    }
  }

  /**
   * Hit testing. Dots are tiny, so instead of per-element hit areas we pick the
   * NEAREST visible node within reach of the pointer (more forgiving on touch).
   * Pressing a node's label or the center title picks it directly.
   */
  private pick(ev: PointerEvent): string | null {
    const nearest = this.nearest(ev);
    // A dot very close to the pointer beats a label/title that happens to
    // overlap it (labels can be long and crowd neighbours on small screens).
    if (nearest && nearest.dist < DOT_PRIORITY) return nearest.key;
    const direct = (ev.target as Element | null)?.closest?.('g.node');
    if (direct) {
      const d = select<Element, Item>(direct).datum();
      if (d && !d.exiting) return d.key;
    }
    return nearest?.key ?? null;
  }

  private nearest(ev: PointerEvent): { key: string; dist: number } | null {
    const rect = (this.svg.node() as SVGSVGElement).getBoundingClientRect();
    const x = ev.clientX - rect.left - this.width / 2;
    const y = ev.clientY - rect.top - this.height / 2;
    let best: string | null = null;
    let bestDist = ev.pointerType === 'mouse' ? PICK_REACH_MOUSE : PICK_REACH_TOUCH;
    for (const it of this.items.values()) {
      const v = this.cur.get(it.key);
      if (it.exiting || !v || v.o < 0.5 || v.size < 1) continue; // not grown yet
      const dist = Math.hypot(px(v.th, v.r) - x, py(v.th, v.r) - y);
      if (dist < bestDist) {
        bestDist = dist;
        best = it.key;
      }
    }
    return best ? { key: best, dist: bestDist } : null;
  }

  private setHover(key: string | null, ev?: PointerEvent) {
    if (key === this.hoverKey) return;
    this.hoverKey = key;
    for (const [k, els] of this.nodeEls) els.g.classList.toggle('hovered', k === key);
    const item = key ? this.items.get(key) : undefined;
    (this.svg.node() as SVGSVGElement).style.cursor = item && !isInert(item) ? 'pointer' : '';
    this.events.onHover(key, ev?.clientX ?? 0, ev?.clientY ?? 0);
  }

  private bindEvents() {
    this.svg
      .on('pointerdown', (ev: PointerEvent) => {
        this.clearPress();
        const key = this.pick(ev);
        const press: Press = { key, x: ev.clientX, y: ev.clientY, fired: false, timer: 0 };
        if (key) {
          press.timer = window.setTimeout(() => {
            press.fired = true;
            this.events.onLongPress(key);
          }, 500);
        }
        this.press = press;
      })
      .on('pointermove', (ev: PointerEvent) => {
        if (ev.pointerType === 'mouse') {
          if (!this.press) this.setHover(this.pick(ev), ev);
        } else if (this.press && Math.hypot(ev.clientX - this.press.x, ev.clientY - this.press.y) > 10) {
          this.clearPress(); // finger is dragging, not tapping
        }
      })
      .on('pointerup', (ev: PointerEvent) => {
        const press = this.press;
        this.clearPress();
        if (!press || press.fired) return;
        const key = this.pick(ev);
        if (!key && !press.key) this.events.onBackground();
        else if (key && key === press.key) {
          if (ev.pointerType === 'mouse') this.setHover(null);
          this.events.onTap(key, ev.pointerType);
        }
      })
      .on('pointercancel', () => this.clearPress())
      .on('pointerleave', (ev: PointerEvent) => {
        this.clearPress();
        if (ev.pointerType === 'mouse') this.setHover(null);
      })
      .on('contextmenu', (ev: Event) => ev.preventDefault());
  }

  private clearPress() {
    if (this.press) clearTimeout(this.press.timer);
    this.press = null;
  }

  /** Screen position of a node (for anchoring the touch preview card). */
  screenPos(key: string): { x: number; y: number } | null {
    const v = this.cur.get(key);
    if (!v) return null;
    const rect = (this.svg.node() as SVGSVGElement).getBoundingClientRect();
    return { x: rect.left + this.width / 2 + px(v.th, v.r), y: rect.top + this.height / 2 + py(v.th, v.r) };
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.clearPress();
  }
}
