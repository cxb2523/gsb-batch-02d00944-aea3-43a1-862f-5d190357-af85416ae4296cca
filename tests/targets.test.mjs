import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from '../dist/vendor/three.module.js';
import {Targets,DAMAGE_TIME} from '../dist/targets.js';
import {Miniguns} from '../dist/weapons.js';
import {makeWorld} from '../dist/world.js';
import {groundHeight} from '../dist/terrain.js';

let serial=0;
const round=()=>({id:++serial,position:new T.Vector3(),velocity:new T.Vector3(0,0,-800),age:0,tracer:true});
const heli={position:new T.Vector3(),orientation:new T.Quaternion(),velocity:new T.Vector3()};

test('finite bullet segments hit the nearest live balloon, including from inside, without tunneling',()=>{
  const targets=new Targets([{x:0,y:0,z:-20},{x:0,y:0,z:-40}]),start=new T.Vector3(),end=new T.Vector3(0,0,-60);
  assert.equal(targets.cast(start,new T.Vector3(0,0,-10)),null);
  assert.equal(targets.cast(new T.Vector3(10,0,0),end),null);
  const hit=targets.cast(start,end);assert.equal(hit.target,targets.targets[0]);assert.ok(Math.abs(hit.distance-17.6)<1e-9);
  targets.pop(hit.target);assert.equal(targets.cast(start,end).target,targets.targets[1]);
  assert.equal(targets.cast(new T.Vector3(0,0,-40),end).distance,0);targets.dispose();
});
test('twin rounds in one volley crack then destroy the same balloon and score once',()=>{
  const root=new T.Group(),wall=new T.Mesh(new T.BoxGeometry(20,20,.1),new T.MeshBasicMaterial());wall.position.z=-30;root.add(wall);
  const targets=new Targets([{x:0,y:0,z:-20},{x:0,y:0,z:-40}]),guns=new Miniguns(root,{targets});
  // Two distinct rounds strike the near balloon in the same step: the first
  // cracks it, the second destroys it. Balloons are scoring volumes, not solid,
  // so both rounds keep flying and mark the wall behind. One score only.
  guns.rounds=[round(),round()];guns.step(heli,false,.08);guns.updateTracers();
  assert.equal(targets.remaining,1);assert.equal(targets.targets[0].state,'destroyed');assert.equal(targets.targets[1].state,'intact','the wall blocks the far balloon');
  assert.equal(targets.score,1,'twin rounds score the balloon exactly once');
  assert.equal(targets.fragments.count,24);
  assert.equal(guns.marks.count,2,'both rounds pass the balloon and strike the wall');
  assert.equal(guns.tracers.count,4,'each round leaves a balloon streak and a wall streak');
  guns.dispose();wall.geometry.dispose();wall.material.dispose();targets.dispose();
});
test('a second volley inside the damage window destroys the balloon and scores',()=>{
  const root=new T.Group(),targets=new Targets([{x:0,y:0,z:-20}]),guns=new Miniguns(root,{targets});
  guns.rounds=[round()];guns.step(heli,false,.05);assert.equal(targets.targets[0].state,'damaged');
  guns.rounds=[round()];guns.step(heli,false,.05);
  assert.equal(targets.targets[0].state,'destroyed');assert.equal(targets.score,1);assert.equal(targets.remaining,0);
  assert.equal(targets.fragments.count,24);
  guns.dispose();targets.dispose();
});
test('swept detection cracks a balloon even when one step jumps past its far side',()=>{
  const targets=new Targets([{x:0,y:0,z:-20}]);
  // The step spans 80 m, far more than the 4.8 m balloon diameter, starting
  // 20 m before it and ending 60 m beyond: only a swept test catches this.
  const start=new T.Vector3(0,0,0),end=new T.Vector3(0,0,-80);
  const hit=targets.cast(start,end);assert.equal(hit.target,targets.targets[0]);
  assert.equal(targets.hit(hit.target,{id:1}),'damaged');assert.equal(targets.targets[0].state,'damaged');
  targets.dispose();
});
test('the same bullet id cannot settle the same balloon twice, even across steps',()=>{
  const targets=new Targets([{x:0,y:0,z:-20}]),target=targets.targets[0];
  assert.equal(targets.hit(target,{id:7}),'damaged');
  assert.equal(targets.hit(target,{id:7}),null,'identical bullet does not score');
  assert.equal(targets.state,undefined);assert.equal(target.state,'damaged');assert.equal(targets.score,0);
  assert.equal(targets.hit(target,{id:8}),'destroyed');assert.equal(targets.score,1);
  targets.dispose();
});
test('a cracked balloon repairs itself after the damage window and never counts as destroyed',()=>{
  const targets=new Targets([{x:0,y:0,z:-20}]),target=targets.targets[0];
  targets.hit(target,{id:1});assert.equal(target.state,'damaged');
  targets.update(DAMAGE_TIME-.01);assert.equal(target.state,'damaged');
  targets.update(.02);assert.equal(target.state,'intact','the window expires back to intact');
  assert.equal(targets.score,0);assert.equal(targets.remaining,1);assert.equal(target.active,true);
  targets.hit(target,{id:2});assert.equal(target.state,'damaged','a late hit only cracks it again');
  assert.equal(targets.score,0);
  targets.dispose();
});
test('reset clears damage timers, the score and destroyed markers for every balloon',()=>{
  const targets=new Targets([{x:0,y:0,z:-20},{x:0,y:0,z:-40}]);
  targets.hit(targets.targets[0],{id:1});
  targets.hit(targets.targets[0],{id:2});targets.hit(targets.targets[1],{id:3});
  assert.equal(targets.score,1);assert.equal(targets.remaining,1);assert.equal(targets.targets[1].state,'damaged');
  targets.reset();
  assert.equal(targets.score,0);assert.equal(targets.remaining,2);assert.equal(targets.fragments.count,0);
  for(const target of targets.targets){assert.equal(target.state,'intact');assert.equal(target.damageTimer,0);assert.equal(target.active,true);assert.equal(target.hitIds.size,0);}
  targets.dispose();
});
test('reset refuses pre-reset bullets via epoch while freshly fired bullets still score',()=>{
  const root=new T.Group(),targets=new Targets([{x:0,y:0,z:-20}]),guns=new Miniguns(root,{targets});
  const stale=round();stale.epoch=targets.epoch;stale.id=99;
  guns.reset();
  // A round that survives the reset still carries the old epoch and is dropped.
  guns.rounds=[stale];guns.step(heli,false,.08);
  assert.equal(targets.targets[0].state,'intact');assert.equal(targets.score,0);assert.equal(guns.rounds.length,0,'stale rounds are discarded');
  const fresh=round();fresh.epoch=targets.epoch;fresh.id=1;guns.rounds=[fresh];guns.step(heli,false,.08);
  assert.equal(targets.targets[0].state,'damaged','a post-reset round still interacts with fresh targets');
  guns.dispose();targets.dispose();
});
test('a slow round overlapping one balloon over several steps settles it exactly once',()=>{
  // A 4 m/s round inside a 2.4 m balloon stays overlapping for several ticks;
  // without per-round dedupe it would crack and then destroy the balloon.
  const targets=new Targets([{x:0,y:0,z:-20}]),guns=new Miniguns(new T.Group(),{targets});
  const slow={id:1,epoch:targets.epoch,position:new T.Vector3(0,0,-17.5),velocity:new T.Vector3(0,0,-4),age:0,tracer:false};
  guns.rounds=[slow];
  for(let i=0;i<6;i++)guns.step(heli,false,1/120);
  assert.equal(targets.targets[0].state,'damaged','repeated overlap from one round only cracks once');
  assert.equal(targets.score,0);assert.equal(targets.remaining,1);
  guns.dispose();targets.dispose();
});
test('balloon bursts spread, expire, stay bounded and release their rendering resources',()=>{
  const targets=new Targets(Array.from({length:40},(_,i)=>({x:i*8,y:10,z:0})));
  for(const target of targets.targets)targets.pop(target);
  assert.equal(targets.remaining,0);assert.equal(targets.score,40);assert.equal(targets.particles.length,768);assert.equal(targets.fragments.count,768);
  const before=targets.particles[0].position.clone();assert.equal(targets.update(.1),true);assert.ok(before.distanceTo(targets.particles[0].position)>.5);
  targets.group.traverse(o=>assert.equal(o.layers.mask,8));
  targets.update(.6);assert.equal(targets.fragments.count,0);assert.equal(targets.group.count,0);assert.equal(targets.update(.1),false);
  targets.reset();assert.equal(targets.remaining,40);assert.equal(targets.score,0);assert.equal(targets.fragments.count,0);
  let disposed=0;for(const mesh of targets.group.children){mesh.geometry.addEventListener('dispose',()=>disposed++);mesh.material.addEventListener('dispose',()=>disposed++);}
  targets.dispose();assert.equal(disposed,8);
});
test('mountains offer visible roof, tree and starter targets with deterministic placement',()=>{
  globalThis.document={createElement:()=>({getContext:()=>new Proxy({}, {get:()=>()=>{}})})};
  const world=makeWorld(new T.Scene());assert.ok(world.targetPlacements.length>60&&world.targetPlacements.length<100);
  for(const kind of ['roof','tree','start'])assert.ok(world.targetPlacements.filter(p=>p.kind===kind).length>=6);
  for(const target of world.targetPlacements)assert.ok(target.y>=groundHeight(target.x,target.z)+2.4,'balloon is above visible terrain');
  for(const target of world.targetPlacements.filter(p=>p.kind==='roof')){
    const b=world.buildings.find(b=>Math.abs(target.x-b.x)<b.w/2&&Math.abs(target.z-b.z)<b.d/2);assert.ok(b);assert.ok(target.y>b.top+2.4);
  }
  const targets=new Targets(world.targetPlacements);assert.equal(targets.group.children.length,4,'targets use fixed-count instanced draws');
  targets.dispose();world.dispose();
});
