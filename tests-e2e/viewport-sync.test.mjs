/**
 * Browser-level verification that every derived view (selection outline, relationship line
 * endpoints, DOF focus, transform gizmo) follows the composite position
 * (base transform + simulation displacement + hierarchical explosion offset).
 *
 * Runs against the throwaway harness page served by Vite; nothing here ships with the app.
 * Run: node tests-e2e/viewport-sync.test.mjs
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const BASE = process.env.HARNESS_URL ?? 'http://127.0.0.1:5199/';
const EPS = 2e-3;

// GL_BACKEND=swiftshader (default) or d3d11 (hardware ANGLE: enables post-processing passes).
const glArgs =
  process.env.GL_BACKEND === 'd3d11'
    ? ['--use-gl=angle', '--use-angle=d3d11']
    : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];

const browser = await chromium.launch({ args: glArgs });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on('pageerror', (err) => errors.push(String(err)));
page.on('console', (msg) => {
  if (msg.type() === 'error') errors.push(msg.text());
});

await page.goto(BASE, { waitUntil: 'networkidle' });
// Cold hardware-GL context creation (D3D11) can take noticeably longer than SwiftShader.
await page.waitForFunction(() => window.viewport && window.THREE, null, {
  timeout: 30000,
});

/** Reads the viewport's private state through the page boundary. */
const vp = (expr) =>
  page.evaluate((e) => {
    const v = window.viewport;
    const fn = new Function('v', 'THREE', `return (${e});`);
    return fn(v, window.THREE);
  }, expr);

/** Runs a statement body (not a single expression) against the viewport. */
const vpRun = (body) =>
  page.evaluate((b) => {
    const v = window.viewport;
    const fn = new Function('v', 'THREE', b);
    return fn(v, window.THREE);
  }, body);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Polls a boolean viewport expression until true; fails after the timeout. */
const waitUntil = async (expr, label, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await vp(expr)) return;
    await wait(50);
  }
  assert.fail(`timed out waiting for: ${label}`);
};

/** World position of a component object, straight from the live scene graph. */
const worldPosition = (id) =>
  vp(`(() => {
    const o = v.componentObjects.get(${JSON.stringify(id)});
    o.updateWorldMatrix(true, false);
    return o.getWorldPosition(new THREE.Vector3()).toArray();
  })()`);

/** Endpoint a relationship tube was built with for the given component id. */
const storedEndpoint = (id) =>
  vp(`(() => {
    const p = v.relationshipEndpoints.get(${JSON.stringify(id)});
    return p ? p.toArray() : null;
  })()`);

const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const approx = (a, b, eps = EPS, label) => {
  const d = distance(a, b);
  assert.ok(d <= eps, `${label ?? 'positions differ'}: |${a}| vs |${b}| distance=${d.toFixed(5)}`);
};

// Pick a component that participates in a relationship.
const [sourceId, targetId] = await vp(`[
  v.project.relationships[0].sourceId,
  v.project.relationships[0].targetId,
]`);
console.log(`relationship endpoints under test: ${sourceId} -> ${targetId}`);

// Headless CI often runs SwiftShader: post-processing passes (outline, bokeh) are then absent by
// design. Assertions on those passes degrade to structural checks instead of failing outright.
const hasOutlinePass = await vp(`Boolean(v.outlinePass)`);
const hasBokehPass = await vp(`Boolean(v.bokehPass)`);
console.log(`post-processing: outline=${hasOutlinePass} bokeh=${hasBokehPass}`);

// ---------------------------------------------------------------------------
// 1. After enabling the relationship overlay, stored endpoints equal the live
//    composite world positions.
// ---------------------------------------------------------------------------
await vpRun(`v.updateState({ showRelationships: true })`);
await wait(120);
assert.equal(await vp(`v.relationshipGroup.visible`), true, 'relationship group should be visible');
for (const id of [sourceId, targetId]) {
  approx(await storedEndpoint(id), await worldPosition(id), EPS, `initial endpoint ${id}`);
}

// ---------------------------------------------------------------------------
// 2. Paused explosion slider: after damping settles, both the part and the
//    relationship endpoint move to the exploded composite position.
// ---------------------------------------------------------------------------
await vpRun(`v.updateState({ explosion: 0.8, examinationMode: 'exploded' })`);
// The on-demand loop keeps re-rendering while the explosion damping settles.
await waitUntil(`!v.isExplosionSettling()`, 'explosion damping to settle via continued requestRender frames');
for (const id of [sourceId, targetId]) {
  approx(await storedEndpoint(id), await worldPosition(id), EPS, `exploded endpoint ${id}`);
}
const explodedPos = await worldPosition(sourceId);
const assembledPos = await vp(`(() => {
  const b = v.baseTransforms.get(${JSON.stringify(sourceId)});
  return [...b.pos];
})()`);
assert.ok(distance(explodedPos, assembledPos) > 0.05, 'selected part should actually be displaced by explosion');

// ---------------------------------------------------------------------------
// 3. Parameter change while paused: simulation displacement changes the part
//    and the endpoint follows within a single requestRender cycle.
// ---------------------------------------------------------------------------
const firstParamId = await vp(`v.project.parameters[0]?.id ?? null`);
if (firstParamId) {
  const spec = await vp(`v.project.parameters.find(p => p.id === ${JSON.stringify(firstParamId)})`);
  const probeValue =
    typeof spec.defaultValue === 'number' ? spec.defaultValue + (spec.max ?? 1) * 0.3 : spec.defaultValue;
  await vpRun(
    `v.setParameters({ ...v['paramValues'], ${JSON.stringify(firstParamId)}: ${JSON.stringify(probeValue)} })`,
  );
  await wait(200);
  for (const id of [sourceId, targetId]) {
    approx(await storedEndpoint(id), await worldPosition(id), EPS, `post-parameter endpoint ${id}`);
  }
}

// ---------------------------------------------------------------------------
// 4. Timeline seek while paused: endpoint lands on the new composite position.
// ---------------------------------------------------------------------------
const cycle = await vp(`v.project.simulation.cycleDuration`);
await vpRun(`v.setTime(${cycle * 0.375})`);
await wait(200);
for (const id of [sourceId, targetId]) {
  approx(await storedEndpoint(id), await worldPosition(id), EPS, `seek endpoint ${id}`);
}

// ---------------------------------------------------------------------------
// 5. Selection outline tracks the part after the explosion move: the outline
//    pass selection holds the *same* mesh objects, which render from live
//    matrices, and the signature cache does not go stale.
// ---------------------------------------------------------------------------
await vpRun(`v.updateState({ selectedComponentId: ${JSON.stringify(sourceId)} })`);
await wait(150);
if (hasOutlinePass) {
  const outlineHoldsLiveMesh = await vp(`(() => {
    const obj = v.componentObjects.get(${JSON.stringify(sourceId)});
    const selected = v.outlinePass.selectedObjects;
    // Mirror updateSelectionOutline(): meshes of nested child components belong to their own
    // component id and are not part of the parent's outline set.
    const meshes = [];
    const collect = (node) => {
      if (node.isMesh) meshes.push(node);
      for (const child of node.children) {
        const childId = child.userData.componentId;
        if (childId && childId !== ${JSON.stringify(sourceId)}) continue;
        collect(child);
      }
    };
    collect(obj);
    return meshes.every((m) => selected.includes(m)) && meshes.length > 0;
  })()`);
  assert.ok(outlineHoldsLiveMesh, 'outline pass must reference the selected part’s live meshes');
  const signatureStable = await vp(`(() => {
    const before = v.outlineSelectionSignature;
    v.updateSelectionOutline();
    return v.outlineSelectionSignature === before;
  })()`);
  assert.ok(signatureStable, 'outline signature should not rebuild on movement-only syncs');

  // Moving the part again keeps the outline mesh references valid (no stale detached objects).
  await vpRun(`v.updateState({ explosion: 0.25 })`);
  await waitUntil(`!v.isExplosionSettling()`, 'second explosion move to settle');
  const outlineStillLive = await vp(`(() => {
    const obj = v.componentObjects.get(${JSON.stringify(sourceId)});
    const selected = v.outlinePass.selectedObjects;
    let live = true;
    selected.forEach((m) => {
      let node = m;
      while (node) { if (node === obj) return; node = node.parent; }
      live = false;
    });
    return live && selected.length > 0;
  })()`);
  assert.ok(outlineStillLive, 'outline selection must still belong to the live component after moving');
} else {
  // Software GL: no outline pass exists, but the selection id must still survive subsequent
  // state changes (the emissive lift in applyExaminationMaterials is the software fallback).
  await vpRun(`v.updateState({ explosion: 0.25 })`);
  await waitUntil(`!v.isExplosionSettling()`, 'second explosion move to settle');
  const selectionTracked = await vp(`v.state.selectedComponentId === ${JSON.stringify(sourceId)}`);
  assert.ok(selectionTracked, 'selection id must stay tracked without a post pass');
}

// ---------------------------------------------------------------------------
// 5b. DOF focus follows the selected part's composite position.
// ---------------------------------------------------------------------------
if (hasBokehPass) {
  await vpRun(`v.updateState({ enableDof: true })`);
  await wait(120);
  const dofFocus = await vp(`(() => {
    const o = v.componentObjects.get(${JSON.stringify(sourceId)});
    o.updateWorldMatrix(true, false);
    const center = o.getWorldPosition(new THREE.Vector3());
    const expected = Math.max(0.2, v.camera.position.distanceTo(center));
    const actual = v.bokehPass.uniforms['focus'].value;
    return { actual, expected };
  })()`);
  assert.ok(
    Math.abs(dofFocus.actual - dofFocus.expected) <= EPS,
    `DOF focus ${dofFocus.actual} must match selected part distance ${dofFocus.expected}`,
  );
}

// ---------------------------------------------------------------------------
// 6. Section plane enabled: relationship endpoints remain world-space and
//    tubes keep an unclipped material (no clipping planes attached).
// ---------------------------------------------------------------------------
await vpRun(`v.updateState({ section: { enabled: true, axis: 'x', position: 0 } })`);
await wait(200);
for (const id of [sourceId, targetId]) {
  approx(await storedEndpoint(id), await worldPosition(id), EPS, `sectioned endpoint ${id}`);
}
const tubesUnclipped = await vp(`(() => {
  if (v.relationshipGroup.children.length === 0) return false;
  return v.relationshipGroup.children.every((m) => {
    const mats = Array.isArray(m.material) ? m.material : [m.material];
    return mats.every((mat) => !mat.clippingPlanes || mat.clippingPlanes.length === 0);
  });
})()`);
assert.ok(tubesUnclipped, 'relationship tubes must not carry the section clip plane');

// ---------------------------------------------------------------------------
// 7. loadProject lifecycle: overlay GPU resources and the outline selection
//    are torn down and rebuilt without referencing the old object graph.
// ---------------------------------------------------------------------------
const oldMeshCount = await vp(`v.relationshipGroup.children.length`);
assert.ok(oldMeshCount > 0, 'overlay should have had tube meshes before reload');
await vpRun(`v.loadProject(v.project, false)`);
await wait(250);
const afterReload = await vp(`(() => ({
  endpoint: v.relationshipEndpoints.get(${JSON.stringify(sourceId)})?.toArray() ?? null,
  live: (() => {
    const o = v.componentObjects.get(${JSON.stringify(sourceId)});
    o.updateWorldMatrix(true, false);
    return o.getWorldPosition(new THREE.Vector3()).toArray();
  })(),
  outlineCount: v.outlinePass ? v.outlinePass.selectedObjects.length : 0,
  groupCount: v.relationshipGroup.children.length,
}))()`);
assert.ok(afterReload.endpoint, 'overlay endpoint cache must be repopulated from the new object graph');
approx(afterReload.endpoint, afterReload.live, EPS, 'reloaded endpoint');
assert.ok(afterReload.groupCount > 0, 'overlay must rebuild after reload');
if (hasOutlinePass) {
  // Selection id survives the reload because the same project still contains the component;
  // the outline set must reference meshes from the NEW graph.
  const newGraphOutline = await vp(`(() => {
    const obj = v.componentObjects.get(${JSON.stringify(sourceId)});
    return v.outlinePass.selectedObjects.every((m) => {
      let node = m;
      while (node) { if (node === obj) return true; node = node.parent; }
      return false;
    });
  })()`);
  assert.ok(newGraphOutline, 'outline selection must point at the reloaded component graph');
}

// Reload onto a project whose id set differs: stale selection is dropped.
await vpRun(`v.updateState({ selectedComponentId: 'definitely_not_a_component' })`);
await vpRun(`v.loadProject(v.project, false)`);
await wait(150);
const staleCleared = await vp(
  hasOutlinePass
    ? `v.state.selectedComponentId === null && v.outlinePass.selectedObjects.length === 0`
    : `v.state.selectedComponentId === null`,
);
assert.ok(staleCleared, 'stale selection id and outline set must clear on loadProject');

// ---------------------------------------------------------------------------
// 8. Endpoint cache suppresses no-op rebuilds: repeated syncs with no movement
//    leave the tube meshes untouched.
// ---------------------------------------------------------------------------
const marker = await vp(`v.relationshipGroup.children[0]?.uuid ?? null`);
await vpRun(`v.syncDerivedSpatialViews(); v.syncDerivedSpatialViews(); v.syncDerivedSpatialViews();`);
const stillSame = await vp(`v.relationshipGroup.children[0]?.uuid === ${JSON.stringify(marker)}`);
assert.ok(stillSame, 'stationary frames must not rebuild relationship geometry');

assert.equal(errors.length, 0, `no browser errors expected, got: ${errors.join(' | ')}`);
await browser.close();
console.log('all viewport sync checks passed');
