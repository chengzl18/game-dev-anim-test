import { AnimationMixer, Box3, LoopOnce, MathUtils, Quaternion, Vector3 } from 'three';

import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

// The stage passes the posed skeleton but not its clip. Read the bundled clip
// for look-ahead so a landing has the same lead-in during playback and seeking.
const folder = new URL('.', import.meta.url);
const assetFolder = folder.pathname.endsWith('/challenge/') ? folder : new URL('../../challenge/', folder);
const sourceClip = (await new GLTFLoader().loadAsync(new URL('Breakdance Freeze Var 2.glb', assetFolder).href)).animations[0];

const clamp = MathUtils.clamp;
const smooth = MathUtils.smoothstep;
const up = new Vector3(0, 1, 0);

// Store the surface in bind space once. The welded samples retain their actual
// skin weights, including blends across the wrist, ankle and toe joints.
function buildLimb(meshes, joint, hand) {
  const subtree = new Set();
  joint.traverse(b => subtree.add(b));
  const samples = [], edges=[], boxes=new Map();
  let palm, nearest = Infinity;
  const knuckle = name => joint.children.find(b => b.name.endsWith(name + '1')).position;
  let palmCenter;
  const fingers = [];
  if (hand) {
    const across = knuckle('Pinky').clone().sub(knuckle('Index'));
    const forward = new Vector3();
    for (const name of ['Index','Middle','Ring','Pinky']) forward.add(knuckle(name));
    forward.multiplyScalar(0.25);
    const normal = across.clone().cross(forward).normalize();
    if (normal.dot(knuckle('Thumb')) < 0) normal.negate();
    palmCenter = forward.multiplyScalar(0.55).addScaledVector(normal, 0.35 * across.length());
  }
  for (const mesh of meshes) {
    const { skinIndex, skinWeight, position } = mesh.geometry.attributes;
    const { bones, boneInverses } = mesh.skeleton;
    const jointIndex = bones.indexOf(joint);
    if (jointIndex < 0) continue;
    if (hand && !fingers.length) {
      for (const b of subtree) {
        if (!b.isBone || b === joint || !b.children.length) continue;
        fingers.push({b,rest:new Quaternion()});
      }
    }
    const seen = new Map(), vertices=[];

    for (let i = 0; i < position.count; ++i) {
      const influences = [];
      let weight = 0;
      for (let k = 0; k < 4; ++k) {
        const w = skinWeight.getComponent(i,k);
        if (!w) continue;
        const b = skinIndex.getComponent(i,k);
        influences.push([b,w]);
        if (subtree.has(bones[b])) weight += w;
      }
      if (weight < 0.5) continue;
      const bind = new Vector3().fromBufferAttribute(position,i).applyMatrix4(mesh.bindMatrix);
      const key = bind.toArray().join(',') + '/' + influences.join(',');
      if (seen.has(key)) { vertices[i]=seen.get(key); continue; }
      const point = { p: new Vector3(), posed: new Vector3(), bind: bind.clone().applyMatrix4(boneInverses[jointIndex]), skin: [] };
      for (const [b,w] of influences) {
        const v = bind.clone().applyMatrix4(boneInverses[b]);
        if (!boxes.has(bones[b])) boxes.set(bones[b],new Box3());
        boxes.get(bones[b]).expandByPoint(v);
        v.multiplyScalar(w);
        point.skin.push({ m: bones[b].matrixWorld.elements, x:v.x, y:v.y, z:v.z, w });
      }
      vertices[i]=samples.length;
      seen.set(key,samples.length);
      samples.push(point);
      if (hand) {
        const distance = bind.applyMatrix4(boneInverses[jointIndex]).distanceToSquared(palmCenter);
        if (distance < nearest) { nearest = distance; palm = point; }
      }
    }
    const idx=mesh.geometry.index, count=idx ? idx.count : position.count;
    const unique=new Set();
    for (let i=0;i<count;i+=3) {
      for (let k=0;k<3;++k) {
        const j=i+k, next=i+(k+1)%3;
        const a=vertices[idx ? idx.getX(j) : j], b=vertices[idx ? idx.getX(next) : next];
        if (a===undefined || b===undefined || a===b) continue;
        const key=Math.min(a,b)*samples.length+Math.max(a,b);
        if (!unique.has(key)) { unique.add(key); edges.push(samples[a],samples[b]); }
      }
    }
  }
  // Use a spatially uniform subset for the look-ahead pass. Keep the full
  // welded skin for the final collision projection at the actual display time.
  const cells = new Map();
  for (const v of samples) {
    const key=v.bind.toArray().map(x=>Math.floor(x/0.85)).join('/');
    if (!cells.has(key)) cells.set(key,v);
  }
  const proxy = [...new Set([...cells.values(), ...(palm ? [palm] : [])])];
  const bounds=[...boxes].map(([bone,box])=>({
    m:bone.matrixWorld.elements, c:box.getCenter(new Vector3()), e:box.getSize(new Vector3()).multiplyScalar(0.5)
  }));
  return { joint, hand, samples, edges, proxy, palm, fingers, bounds };

}

// A weighted skin point stays inside the union's axis-aligned bounds.
function aboveStairs(limb,terrain) {
  let y=Infinity,z=Infinity;
  for (const {m,c,e} of limb.bounds) {
    y=Math.min(y,m[1]*c.x+m[5]*c.y+m[9]*c.z+m[13]-Math.abs(m[1])*e.x-Math.abs(m[5])*e.y-Math.abs(m[9])*e.z);
    z=Math.min(z,m[2]*c.x+m[6]*c.y+m[10]*c.z+m[14]-Math.abs(m[2])*e.x-Math.abs(m[6])*e.y-Math.abs(m[10])*e.z);
  }
  const step=terrain.treads[clamp(terrain.cell(z-1e-5),0,terrain.treads.length-1)];
  return y>step.height+0.06;
}

function readSurface(samples) {
  let low = Infinity;
  for (const sample of samples) {
    let px = 0, py = 0, pz = 0;
    for (const {m,x,y,z,w} of sample.skin) {
      px += m[0]*x + m[4]*y + m[8]*z + m[12]*w;
      py += m[1]*x + m[5]*y + m[9]*z + m[13]*w;
      pz += m[2]*x + m[6]*y + m[10]*z + m[14]*w;
    }
    sample.p.set(px,py,pz);
    low = Math.min(low,py);
  }
  return low;
}

const positionOf = bone => bone.getWorldPosition(new Vector3());


// Choose the open, weight-bearing finger pose that the dancer actually uses.
function prepareHands(limbs,pose,count) {
  const best=new Map();
  for (let i=0;i<=count;i+=2) {
    pose(i);
    const lows=limbs.map(l=>readSurface(l.proxy)), lowest=Math.min(...lows);
    limbs.forEach((l,j)=>{
      if (!l.hand) return;
      const gap=l.palm.p.y-lows[j]+Math.max(0,lows[j]-lowest-0.015);
      if (!best.has(l) || gap<best.get(l).gap) best.set(l,{gap,i});
    });
  }
  for (const [l,{i}] of best) {
    pose(i);
    const original=l.fingers.map(f=>f.b.quaternion.clone());
    readSurface(l.samples);
    // Open just the fingers that protrude below the heel of the loaded palm.
    // Keep the knuckle axes and the bend of each remaining phalanx from the clip.
    for (const knuckle of l.joint.children) {
      if (!knuckle.children.length) continue;
      const matrices=new Set();
      knuckle.traverse(b=>matrices.add(b.matrixWorld.elements));
      let low=l.palm.p.y;
      for (const v of l.samples) {
        if (v.skin.some(w=>matrices.has(w.m))) low=Math.min(low,v.p.y);
      }
      const lift=clamp((l.palm.p.y-low-0.004)/0.07,0,0.14);
      const direction=positionOf(knuckle.children[0]).sub(positionOf(knuckle)).normalize();
      const axis=direction.cross(up).normalize()
        .applyQuaternion(l.joint.getWorldQuaternion(new Quaternion()).invert());
      knuckle.quaternion.premultiply(new Quaternion().setFromAxisAngle(axis,lift));
    }
    l.joint.updateWorldMatrix(false,true);
    for (const f of l.fingers) f.rest.copy(f.b.quaternion);
    readSurface(l.samples);
    const inverse=l.joint.getWorldQuaternion(new Quaternion()).invert();
    const cloud=l.samples.map(v=>v.p.clone().sub(l.palm.p).applyQuaternion(inverse));
    const n=up.clone().applyQuaternion(inverse);
    const distance=v=>{
      let low=0;
      for (const p of cloud) low=Math.min(low,p.dot(v));
      return -low;
    };
    let error=distance(n);
    for (let angle=0.24;angle>0.0004;angle*=0.6) {
      const a=new Vector3(1,0,0).cross(n).normalize(), b=n.clone().cross(a), start=n.clone();
      for (let k=0;k<20;++k) {
        const theta=k*Math.PI/10;
        const v=start.clone().addScaledVector(a,angle*Math.cos(theta)).addScaledVector(b,angle*Math.sin(theta)).normalize();
        const d=distance(v);
        if (d<error) { error=d; n.copy(v); }
      }
    }
    l.palmInward=n;
    l.fingers.forEach((f,k)=>f.b.quaternion.copy(original[k]));
  }
}

function openHand(limb, weight) {
  for (const { b, rest } of limb.fingers) b.quaternion.slerp(rest,weight);
  limb.joint.updateWorldMatrix(false,true);
}

const identity = new Quaternion();
function measure(limb, weight, samples, localWrist,tilt,align,gap,planned) {
  if (limb.hand && weight) openHand(limb,weight);
  readSurface(samples);
  const joint = positionOf(limb.joint);
  const wrist = new Quaternion();
  const world=limb.joint.getWorldQuaternion(new Quaternion());
  if (limb.hand && localWrist) wrist.copy(world).multiply(localWrist).multiply(world.clone().invert());
  if (tilt) wrist.premultiply(identity.clone().slerp(tilt.clone().invert(),align));
  if (planned) wrist.copy(planned);
  if (limb.hand && weight) {
    const n=limb.palmInward.clone().applyQuaternion(world);
    const level=new Quaternion().setFromUnitVectors(n.applyQuaternion(wrist),up);
    const load=planned ? 0.45*(1-smooth(gap,0.07,0.17))*weight : localWrist ? (1-smooth(gap,0.055,0.13))*weight : weight;
    wrist.premultiply(identity.clone().slerp(level,load));
  }
  let low=Infinity;
  for (const v of samples) {
    v.posed.copy(v.p).sub(joint).applyQuaternion(wrist).add(joint);
    low=Math.min(low,v.posed.y);
  }
  return {joint,wrist,low};
}

function makeTerrain(steps) {
  const treads=[...steps].sort((a,b)=>a.back-b.back);
  const first=treads[0], last=treads.at(-1), depth=first.front-first.back;
  const rise=Math.abs(treads[1].height-first.height);
  function height(x,z) {
    if (x<first.left || x>first.right || z<first.back || z>last.front) return 0;
    const i=clamp(Math.floor((z-first.back)/depth),0,treads.length-1);
    return z<=treads[i].back+1e-9 && i>0 ? Math.max(treads[i].height,treads[i-1].height) : treads[i].height;
  }
  const seams=[first.back,...treads.map(t=>t.front)];
  const tops=seams.map((_,i)=>Math.max(treads[i-1]?.height ?? 0,treads[i]?.height ?? 0));
  const cell=z=>clamp(Math.floor((z-first.back)/depth),-1,treads.length);
  return {treads,rise,height,cell,seams,tops};
}

function footprint(samples, low, rise) {
  let back=Infinity, x=0, z=0, sum=0;
  for (const {posed:p} of samples) {
    if (p.y < low+rise+0.002) back=Math.min(back,p.z);
    const w=Math.max(0,0.015-(p.y-low));
    x+=p.x*w; z+=p.z*w; sum+=w;
  }
  return {back,x:x/sum,z:z/sum};
}

function chooseFooting(z,back,treads) {
  let move=Infinity, tread;
  for (const s of treads) {
    const start=s.back+Math.max(0.025,0.014+z-back);
    const delta=clamp(z,start,Math.max(start,s.front-0.025))-z;
    if (Math.abs(delta)<Math.abs(move)) { move=delta; tread=s; }
  }
  return {move,tread};
}

function clearance(samples,shift,terrain) {
  let delta=-Infinity;
  for (const {posed:p} of samples) delta=Math.max(delta,terrain.height(p.x+shift.x,p.z+shift.z)-p.y);
  return delta;
}

// A triangle can hit the upper lip even when all three vertices clear it.
function surfaceClearance(limb,terrain) {
  let lift=-Infinity;
  for (const v of limb.samples) {
    const p=v.p;
    v.cell=terrain.cell(p.z);
    lift=Math.max(lift,terrain.height(p.x,p.z)-p.y);
  }
  const {left,right}=terrain.treads[0];
  for (let i=0;i<limb.edges.length;i+=2) {
    const a=limb.edges[i], b=limb.edges[i+1];
    if (a.cell===b.cell) continue;
    const p=a.p, q=b.p;
    for (let k=Math.min(a.cell,b.cell)+1;k<=Math.max(a.cell,b.cell);++k) {
      const t=(terrain.seams[k]-p.z)/(q.z-p.z);
      const x=p.x+t*(q.x-p.x);
      if (x>=left && x<=right) lift=Math.max(lift,terrain.tops[k]-p.y-t*(q.y-p.y));
    }
  }
  return lift;
}

// Apply a symmetric time filter to corrections only, preserving the clip's
// unfiltered joint rotations, including its rapid accelerations and stops.
function kernel(frames, index, sigma, visit) {
  const radius=Math.ceil(3*sigma);
  for (let k=Math.max(0,index-radius); k<=Math.min(frames.length-1,index+radius); ++k) {
    const d=(k-index)/sigma;
    visit(frames[k],Math.exp(-0.5*d*d));
  }
}

function filterVector(frames,index,sigma,select) {
  const v=new Vector3();
  let total=0;
  kernel(frames,index,sigma,(f,w)=>{ v.addScaledVector(select(f),w); total+=w; });
  return v.divideScalar(total);
}

function filterRotation(frames,index,sigma,select) {
  const ref=select(frames[index]);
  const q=new Quaternion(0,0,0,0);
  kernel(frames,index,sigma,(f,w)=>{
    const r=select(f);
    if (r.dot(ref)<0) w=-w;
    q.set(q.x+w*r.x,q.y+w*r.y,q.z+w*r.z,q.w+w*r.w);
  });
  return q.normalize();
}

function rotationsForIK(limb, shift) {
  const end=limb.joint, mid=end.parent, base=mid.parent;
  const a=positionOf(base), b=positionOf(mid), c=positionOf(end);
  const axis=c.clone().add(shift).sub(a).normalize();
  const original=c.clone().sub(a).normalize();
  const bend=b.clone().sub(a);
  bend.addScaledVector(original,-bend.dot(original)).normalize()
    .applyQuaternion(new Quaternion().setFromUnitVectors(original,axis));
  const upper=a.distanceTo(b), lower=b.distanceTo(c);
  const dist=clamp(c.clone().add(shift).distanceTo(a),Math.abs(upper-lower)+1e-5,upper+lower-1e-5);
  const along=(dist*dist+upper*upper-lower*lower)/(2*dist);
  const elbow=a.clone().addScaledVector(axis,along)
    .addScaledVector(bend,Math.sqrt(Math.max(0,upper*upper-along*along)));
  const swing=new Quaternion().setFromUnitVectors(b.clone().sub(a).normalize(),elbow.clone().sub(a).normalize());
  const afterLower=c.clone().sub(b).applyQuaternion(swing);
  const turn=new Quaternion().setFromUnitVectors(afterLower.normalize(),a.clone().addScaledVector(axis,dist).sub(elbow).normalize());
  function intoParent(q,parentWorld) {
    return parentWorld.clone().invert().multiply(q).multiply(parentWorld);
  }
  return [intoParent(swing,base.parent.getWorldQuaternion(new Quaternion())),
    intoParent(turn,base.getWorldQuaternion(new Quaternion()).premultiply(swing))];
}

function forearmOrShinWorld(end,upper,lower) {
  const mid=end.parent, base=mid.parent;
  return base.parent.getWorldQuaternion(new Quaternion())
    .multiply(upper).multiply(base.quaternion).multiply(lower).multiply(mid.quaternion);
}

function targetShift(l,samples,terrain,root,horizontal,plant,contact,align,gap,joint,tiltShift) {
      const desired=horizontal.clone();
      desired.x-=(root.x+tiltShift.x)*contact;
      desired.z-=(root.z+tiltShift.z)*contact;
      if (l.hand && align) {
        
        desired.x=(plant.x-l.palm.posed.x)*align;
        desired.z=(plant.z-l.palm.posed.z)*align;
      }
      
      if (!l.hand && contact>0) {
        let low=Infinity;
        for (const v of samples) low=Math.min(low,v.posed.y);
        const sole=footprint(samples,low,terrain.rise);
        const {move}=chooseFooting(sole.z+desired.z,sole.back+desired.z,terrain.treads);
        desired.z+=clamp(move,-0.033,0.033)*contact;
      }
      const approach=l.hand ? clamp((gap-0.145)*4,0,0.052) : 0;
      const dy=clearance(samples,desired,terrain)+approach+0.0001;
      const adhesion = l.hand && align>0.999 ? 1 : contact;
      desired.y=Math.max(dy,dy*adhesion);
      if (!l.hand && terrain.height(joint.x+desired.x,joint.z+desired.z)===0 && gap>0.045)
        desired.y=Math.max(0,dy);
  return desired;
}

function plan(dancer, hips, limbs, terrain, duration) {
  const mixer=new AnimationMixer(dancer);
  const action=mixer.clipAction(sourceClip);
  action.setLoop(LoopOnce,1).play();
  action.clampWhenFinished=true;
  const count=Math.round(duration*60);
  const frames=[];
  const saved=[];
  dancer.traverse(b=>saved.push([b,b.position.clone(),b.quaternion.clone(),b.scale.clone()]));
  // AnimationMixer caches previously written values. Restore procedural finger
  // changes explicitly even where the clip holds a constant key.
  const rootPosition=dancer.position.clone(), rootRotation=dancer.quaternion.clone();
  function pose(i) {
    dancer.position.copy(rootPosition); dancer.quaternion.copy(rootRotation);
    action.time=Math.min(duration-1e-6,i*duration/count);
    mixer.update(0);
    dancer.updateMatrixWorld(true);
  }
  prepareHands(limbs,pose,count);
  for (let i=0;i<=count;++i) {
    pose(i);
    const lows=limbs.map(l=>readSurface(l.proxy));
    const lowest=Math.min(...lows);
    const states=limbs.map((l,j)=>{
      const gap=lows[j]-lowest;
      const contact=1-smooth(gap,0.055,0.17);
      const align=l.hand ? 1-smooth(gap,0.13,0.32) : contact;
      const rawFingers=l.fingers.map(f=>f.b.quaternion.clone());
      const {joint,low,wrist}=measure(l,align,l.proxy);
      const world=l.joint.getWorldQuaternion(new Quaternion());
      const localWrist=world.clone().invert().multiply(wrist).multiply(world);
      const sole=footprint(l.proxy,low,terrain.rise);
      const p=l.hand ? l.palm.posed : sole;
      const shift=new Vector3();
      const {move,tread:chosen}=chooseFooting(p.z,sole.back,terrain.treads);
      shift.z=move;
      l.fingers.forEach((f,k)=>f.b.quaternion.copy(rawFingers[k]));
      return {contact,align,gap,localWrist,importance:Math.exp(-gap/0.028), shift,chosen,
        joint, base:positionOf(l.joint.parent.parent), mid:positionOf(l.joint.parent),
        anchor:new Vector3(p.x,0,p.z),back:sole.back,low,rawLow:lows[j]};
    });
    frames.push({states,hip:positionOf(hips)});
  }
  // Lock a supporting palm across the entire stance. Decide the landing
  // tread from the whole loaded interval, so a seek gives the same placement.
  for (const [j,l] of limbs.entries()) {
    if (!l.hand) continue;
    let start=0;
    while (start<frames.length) {
      if (!frames[start].states[j].align) { ++start; continue; }
      let stop=start;
      const anchor=new Vector3();
      let sum=0, extent=0;
      while (stop<frames.length && frames[stop].states[j].align) {
        const s=frames[stop++].states[j], w=s.align**4;
        anchor.addScaledVector(s.anchor,w); sum+=w;
        if (s.contact>0.9) extent=Math.max(extent,s.anchor.z-s.back);
      }
      const loaded=[];
      for (let i=start;i<stop;++i) if (frames[i].states[j].gap<0.14) loaded.push(i);
      if (!loaded.length || !loaded.some(i=>frames[i].states[j].gap<0.05)) {
        for (let i=start;i<stop;++i) {
          const s=frames[i].states[j];
          s.align=0; s.contact=0; s.localWrist.identity();
        }
        start=stop; continue;
      }
      const first=loaded[0], last=loaded.at(-1);
      // Once the palm lifts, retain the clip's release gesture. Fade the
      // last planted wrist offset in hand-local space as the arm swings away.
      for (let i=Math.max(0,first-13);i<=Math.min(frames.length-1,last+13);++i) {
        const k=clamp(i,first,last);
        if (k===i) continue;
        const weight=1-MathUtils.smootherstep(Math.abs(i-k),0,13);
        const s=frames[i].states[j];
        s.localWrist=identity.clone().slerp(frames[k].states[j].localWrist,weight);
        s.fingerWeight=weight;
      }
      anchor.divideScalar(sum);
      let best=Infinity, z=anchor.z, tread;
      for (const t of terrain.treads) {
        const lo=t.back+Math.max(0.036,extent+0.008);
        const value=clamp(anchor.z,lo,Math.max(lo,t.front-0.036));
        if (Math.abs(value-anchor.z)<best) { best=Math.abs(value-anchor.z); z=value; tread=t; }
      }
      anchor.z=z;
      for (let i=start;i<stop;++i) {
        const s=frames[i].states[j];
        s.plant=anchor;
        s.shift.copy(anchor).sub(s.anchor);
        s.chosen=tread;
      }
      start=stop;
    }
  }
  for (const [i,f] of frames.entries()) {
    f.states.forEach((s,j)=>{s.easeWrist=filterRotation(frames,i,2.7,k=>k.states[j].localWrist);});
  }
  // Fit a common body inclination where two supports land at different
  // elevations. A single planted limb leaves the original torso angle intact.
  for (const f of frames) {
    let meanZ=0, meanH=0, sum=0;
    for (const s of f.states) {
      const w=Math.exp(-s.gap/0.045);
      meanZ+=w*s.anchor.z; meanH+=w*s.chosen.height; sum+=w;
    }
    meanZ/=sum; meanH/=sum;
    let cov=0, variance=0.020;
    for (const s of f.states) {
      const w=Math.exp(-s.gap/0.045), dz=s.anchor.z-meanZ;
      cov+=w*dz*(s.chosen.height-meanH); variance+=w*dz*dz;
    }
    f.angle=clamp(-Math.atan(cov/variance),0,0.31);
  }
  frames.forEach((f,i)=>{
    let angle=0, sum=0;
    kernel(frames,i,4.5,(g,w)=>{ angle+=g.angle*w; sum+=w; });
    f.tilt=new Quaternion().setFromAxisAngle(new Vector3(1,0,0),angle/sum);
  });
  for (const frame of frames) {
    const root=new Vector3();
    let sum=0;
    for (const s of frame.states) {
      s.shift.multiplyScalar(s.align);
      s.shift.y=s.chosen.height-s.low+0.0001;
      s.tiltShift=s.joint.clone().sub(frame.hip).applyQuaternion(frame.tilt).add(frame.hip).sub(s.joint);
      root.addScaledVector(s.shift.clone().sub(s.tiltShift),s.importance);
      sum+=s.importance;
    }
    root.divideScalar(sum);
    // With feet on different levels the lowest straight leg limits how far
    // the pelvis can rise. Respect its reach before smoothing weight transfer.
    for (const s of frame.states) {
      if (s.gap>0.062) continue;
      const goal=s.joint.clone().add(s.shift);
      const hipBase=s.base.clone().sub(frame.hip).applyQuaternion(frame.tilt).add(frame.hip);
      const dx=goal.x-hipBase.x-root.x, dz=goal.z-hipBase.z-root.z;
      const reach=s.mid.distanceTo(s.base)+s.mid.distanceTo(s.joint);
      if (hipBase.y>goal.y-root.y) {
        const ceiling=goal.y+Math.sqrt(Math.max(0,reach*reach-dx*dx-dz*dz))-hipBase.y;
        root.y-=Math.max(0,root.y-ceiling)*s.contact;
      }
    }
    frame.desiredRoot=root;
  }
  frames.forEach((f,i)=>{ f.root=filterVector(frames,i,3.8,k=>k.desiredRoot); });
  for (let i=0;i<frames.length;++i) {
    const frame=frames[i];
    pose(i);
    tiltAtHip(dancer,frame.hip,frame.tilt);
    for (const [j,l] of limbs.entries()) {
      const s=frame.states[j];
      s.horizontal=filterVector(frames,i,0.85,k=>k.states[j].shift);
      const rawFingers=l.fingers.map(f=>f.b.quaternion.clone());
      const {joint}=measure(l,s.fingerWeight ?? s.align,l.proxy,s.easeWrist,frame.tilt,s.align,s.gap);
      for (const v of l.proxy) v.posed.add(frame.root);
      const shift=targetShift(l,l.proxy,terrain,frame.root,s.horizontal,s.plant,s.contact,s.align,s.gap,joint.add(frame.root),s.tiltShift);
      s.ik=rotationsForIK(l,shift);
      l.fingers.forEach((f,k)=>f.b.quaternion.copy(rawFingers[k]));
    }
  }
  frames.forEach((f,i)=>{
    for (const [j,s] of f.states.entries()) {
      s.filtered=s.ik.map((_,b)=>filterRotation(frames,i,2.6,k=>k.states[j].ik[b]));

    }
  });
  for (const [i,f] of frames.entries()) {
    pose(i);
    tiltAtHip(dancer,f.hip,f.tilt);
    for (const [j,l] of limbs.entries()) {
      const s=f.states[j], end=l.joint;
      const world=end.getWorldQuaternion(new Quaternion());
      const fingers=s.fingerWeight ?? s.align;
      const q=world.clone().multiply(s.easeWrist).multiply(world.clone().invert());
      q.premultiply(identity.clone().slerp(f.tilt.clone().invert(),s.align));
      if (l.hand && fingers) {
        const n=l.palmInward.clone().applyQuaternion(world).applyQuaternion(q);
        const level=new Quaternion().setFromUnitVectors(n,up);
        q.premultiply(identity.clone().slerp(level,(1-smooth(s.gap,0.055,0.13))*fingers));
      }
      s.endOffset=forearmOrShinWorld(end,...s.filtered).invert().multiply(q).multiply(world).multiply(end.quaternion.clone().invert());
    }
  }
  for (const [i,f] of frames.entries()) {
    f.states.forEach((s,j)=>{s.smoothEnd=filterRotation(frames,i,limbs[j].hand ? 2.0 : 3.3,k=>k.states[j].endOffset);});
  }
  mixer.uncacheRoot(dancer);
  for (const [b,p,q,s] of saved) { b.position.copy(p); b.quaternion.copy(q); b.scale.copy(s); }
  dancer.updateMatrixWorld(true);
  return frames;
}

function tiltAtHip(dancer,hip,tilt) {
  dancer.position.sub(hip).applyQuaternion(tilt).add(hip);
  dancer.quaternion.premultiply(tilt);
  dancer.updateMatrixWorld(true);
}

export function createAdapter({dancer,hips,steps,duration}) {
  const meshes=[], joints=[];
  dancer.traverse(b=>{
    if (b.isSkinnedMesh) meshes.push(b);
    if (b.isBone && /(Left|Right)(Hand|Foot)$/.test(b.name)) joints.push(b);
  });
  const limbs=joints.map(b=>buildLimb(meshes,b,b.name.endsWith('Hand')));
  const terrain=makeTerrain(steps);
  const frames=plan(dancer,hips,limbs,terrain,duration);
  return function adapt({time}) {
    const t=clamp(time/duration,0,1)*(frames.length-1);
    const a=frames[Math.floor(t)], b=frames[Math.ceil(t)], u=t-Math.floor(t);
    const root=a.root.clone().lerp(b.root,u);
    const tilt=a.tilt.clone().slerp(b.tilt,u);
    const hip=positionOf(hips);
    tiltAtHip(dancer,hip,tilt);
    dancer.position.add(root);
    dancer.updateMatrixWorld(true);
    for (const [j,l] of limbs.entries()) {
      const s=a.states[j], n=b.states[j];
      const contact=MathUtils.lerp(s.contact,n.contact,u);
      const end=l.joint, mid=end.parent, base=mid.parent;
      const align=MathUtils.lerp(s.align,n.align,u);
      const fingers=MathUtils.lerp(s.fingerWeight ?? s.align,n.fingerWeight ?? n.align,u);
      if (!contact && !align && !fingers && s.filtered.every(q=>Math.abs(q.w)>0.9999999)
          && n.filtered.every(q=>Math.abs(q.w)>0.9999999) && aboveStairs(l,terrain)) continue;
      const wristOffset=s.easeWrist.clone().slerp(n.easeWrist,u);
      const gap=MathUtils.lerp(s.gap,n.gap,u);
      const upper=s.filtered[0].clone().slerp(n.filtered[0],u);
      const lower=s.filtered[1].clone().slerp(n.filtered[1],u);
      const endOffset=s.smoothEnd.clone().slerp(n.smoothEnd,u);
      const planned=forearmOrShinWorld(end,upper,lower).multiply(endOffset).multiply(end.quaternion)
        .multiply(end.getWorldQuaternion(new Quaternion()).invert());
      const {joint,wrist}=measure(l,fingers,l.samples,wristOffset,tilt,align,gap,planned);
      const horizontal=s.horizontal.clone().lerp(n.horizontal,u);
      const desired=targetShift(l,l.samples,terrain,root,horizontal,s.plant || n.plant,contact,align,gap,joint,s.tiltShift.clone().lerp(n.tiltShift,u));
      const target=joint.add(desired);
      const world=end.getWorldQuaternion(new Quaternion()).premultiply(wrist);
      base.quaternion.premultiply(upper);
      mid.quaternion.premultiply(lower);
      mid.updateWorldMatrix(true,false);
      end.quaternion.copy(mid.getWorldQuaternion(new Quaternion()).invert().multiply(world));
      end.updateWorldMatrix(false,true);
      const offset=target.sub(positionOf(end)).multiplyScalar(Math.max(contact, l.hand ? align : 0));

      base.position.copy(base.parent.worldToLocal(positionOf(base).add(offset)));
      base.updateWorldMatrix(false,true);
      // Wrist/ankle seam vertices also carry parent weights. Recheck the
      // blended result instead of assuming the contact patch was rigid.
      readSurface(l.samples);
      const correction=surfaceClearance(l,terrain);
      if (correction>0) {
        base.position.copy(base.parent.worldToLocal(positionOf(base).addScaledVector(up,correction+0.0001)));
        base.updateWorldMatrix(false,true);
      }
    }
  };
}
