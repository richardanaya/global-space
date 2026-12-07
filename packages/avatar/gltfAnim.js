import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

// Bone name mapping: UAL1 glTF node name → Ruth avatar bone name.
// Both skeletons use hierarchy-compatible names but the UAL1 rig uses
// glTF convention (lowercase, _l/_r suffix) while Ruth uses Second Life
// bone names (m-prefix, CamelCase).  Leaf bones without a Ruth
// counterpart (finger tips, ball joint, root) are left unmapped and
// their tracks are silently dropped.
const UAL1_TO_RUTH = {
  root: null,
  pelvis: 'mPelvis',
  spine_01: 'mSpine1',
  spine_02: 'mSpine2',
  spine_03: 'mSpine3',
  neck_01: 'mNeck',
  Head: 'mHead',
  clavicle_l: 'mCollarLeft',
  upperarm_l: 'mShoulderLeft',
  lowerarm_l: 'mElbowLeft',
  hand_l: 'mWristLeft',
  thumb_01_l: 'mHandThumb1Left',
  thumb_02_l: 'mHandThumb2Left',
  thumb_03_l: 'mHandThumb3Left',
  thumb_04_leaf_l: null, // fingertip — no Ruth bone
  index_01_l: 'mHandIndex1Left',
  index_02_l: 'mHandIndex2Left',
  index_03_l: 'mHandIndex3Left',
  index_04_leaf_l: null,
  middle_01_l: 'mHandMiddle1Left',
  middle_02_l: 'mHandMiddle2Left',
  middle_03_l: 'mHandMiddle3Left',
  middle_04_leaf_l: null,
  ring_01_l: 'mHandRing1Left',
  ring_02_l: 'mHandRing2Left',
  ring_03_l: 'mHandRing3Left',
  ring_04_leaf_l: null,
  pinky_01_l: 'mHandPinky1Left',
  pinky_02_l: 'mHandPinky2Left',
  pinky_03_l: 'mHandPinky3Left',
  pinky_04_leaf_l: null,
  clavicle_r: 'mCollarRight',
  upperarm_r: 'mShoulderRight',
  lowerarm_r: 'mElbowRight',
  hand_r: 'mWristRight',
  thumb_01_r: 'mHandThumb1Right',
  thumb_02_r: 'mHandThumb2Right',
  thumb_03_r: 'mHandThumb3Right',
  thumb_04_leaf_r: null,
  index_01_r: 'mHandIndex1Right',
  index_02_r: 'mHandIndex2Right',
  index_03_r: 'mHandIndex3Right',
  index_04_leaf_r: null,
  middle_01_r: 'mHandMiddle1Right',
  middle_02_r: 'mHandMiddle2Right',
  middle_03_r: 'mHandMiddle3Right',
  middle_04_leaf_r: null,
  ring_01_r: 'mHandRing1Right',
  ring_02_r: 'mHandRing2Right',
  ring_03_r: 'mHandRing3Right',
  ring_04_leaf_r: null,
  pinky_01_r: 'mHandPinky1Right',
  pinky_02_r: 'mHandPinky2Right',
  pinky_03_r: 'mHandPinky3Right',
  pinky_04_leaf_r: null,
  thigh_l: 'mHipLeft',
  calf_l: 'mKneeLeft',
  foot_l: 'mAnkleLeft',
  ball_l: 'mFootLeft',
  ball_leaf_l: null, // toe tip
  thigh_r: 'mHipRight',
  calf_r: 'mKneeRight',
  foot_r: 'mAnkleRight',
  ball_r: 'mFootRight',
  ball_leaf_r: null,
};

// ---- module state (lazy-initialised, per GLB file) ------------------

// Each UAL GLB (UAL1, UAL2, …) shares the identical 67-bone skeleton but
// carries its own animation set, so clips are cached per file path.
const _cache = new Map();    // glbFile -> Map<glbAnimName, AnimationClip>
const _loading = new Map();  // glbFile -> Promise (dedupes concurrent loads)

const _qTmp = new THREE.Quaternion();

// ---- public API ------------------------------------------------------

// Load a UAL GLB, retarget every animation in it, and cache the clips.
// `avatar` supplies the pelvis rest pose/height needed to retarget root
// motion. Safe to call repeatedly / concurrently for the same file — it
// loads once.
export async function initGltfAnim(glbFile, avatar, signal) {
  if (_cache.has(glbFile)) return;
  if (_loading.has(glbFile)) return _loading.get(glbFile);
  const p = _loadAndRetarget(glbFile, avatar, signal).then((clips) => {
    _cache.set(glbFile, clips);
    _loading.delete(glbFile);
  }, (err) => {
    _loading.delete(glbFile);
    throw err;
  });
  _loading.set(glbFile, p);
  return p;
}

// Return a retargeted AnimationClip for the named animation in a loaded GLB,
// or null if not found. Throws if the file hasn't been initialised yet.
export function getGltfClip(glbFile, glbAnimName) {
  const clips = _cache.get(glbFile);
  if (!clips) throw new Error(`glTF animations for ${glbFile} not initialised — call initGltfAnim(glbFile) first`);
  return clips.get(glbAnimName) ?? null;
}

async function _loadAndRetarget(glbFile, avatar, signal) {
  const loader = new GLTFLoader();
  const gltf = await loader.loadAsync(glbFile, undefined, signal ? { signal } : undefined);
  const nodes = gltf.parser.json.nodes || [];

  // Native Ruth2 Z-up animation GLB (e.g. Scientist_Female.glb): bones are already
  // named mPelvis/mTorso/... with identity rest rotations in Ruth2 bone-local space!
  if (nodes.some((n) => n.name === 'mPelvis')) {
    const pelvisNode = nodes.find((n) => n.name === 'mPelvis');
    const t0 = pelvisNode?.translation
      ? new THREE.Vector3(pelvisNode.translation[0], pelvisNode.translation[1], pelvisNode.translation[2])
      : new THREE.Vector3(0, 0, 1.067);
    const ruthRest = avatar?.parts?.body?.rest?.get('mPelvis')?.p ?? t0;
    const v = new THREE.Vector3();

    const clips = new Map();
    for (const glbAnim of gltf.animations) {
      const tracks = [];
      for (const track of glbAnim.tracks) {
        const dotIdx = track.name.lastIndexOf('.');
        const nodeName = dotIdx > 0 ? track.name.slice(0, dotIdx) : track.name;
        const prop = dotIdx > 0 ? track.name.slice(dotIdx + 1) : '';
        if (!nodeName.startsWith('m')) continue;
        if (prop === 'quaternion') {
          tracks.push(new THREE.QuaternionKeyframeTrack(
            `${nodeName}.quaternion`,
            Array.isArray(track.times) ? new Float32Array(track.times) : new Float32Array(track.times),
            new Float32Array(track.values),
          ));
        } else if (prop === 'position' && nodeName === 'mPelvis') {
          const values = new Float32Array(track.values.length);
          for (let i = 0; i < track.values.length; i += 3) {
            v.fromArray(track.values, i).sub(t0).add(ruthRest);
            v.toArray(values, i);
          }
          tracks.push(new THREE.VectorKeyframeTrack(
            'mPelvis.position',
            Array.isArray(track.times) ? new Float32Array(track.times) : new Float32Array(track.times),
            values,
          ));
        }
      }
      if (tracks.length) {
        clips.set(glbAnim.name, new THREE.AnimationClip(glbAnim.name, glbAnim.duration, tracks));
      }
    }
    return clips;
  }

  const ctx = _buildXform(nodes, avatar);

  const clips = new Map();
  for (const glbAnim of gltf.animations) {
    const clip = _retargetGltfClip(glbAnim, ctx);
    if (clip) clips.set(glbAnim.name, clip);
  }
  return clips;
}

// Build the retarget context from a GLB's node list + the target avatar.
// Returns { xform: Map<glbNodeName, { P, Pinv, restInv }>, pelvisPos } where
// pelvisPos carries everything needed to retarget root (pelvis) translation.
function _buildXform(nodes, avatar) {
  // Per-node LOCAL rest rotation (node[].rotation), and child→parent index map.
  const localRest = nodes.map((node) =>
    (node.rotation && node.rotation.length === 4)
      ? new THREE.Quaternion(node.rotation[0], node.rotation[1], node.rotation[2], node.rotation[3])
      : new THREE.Quaternion());
  const parentOf = new Array(nodes.length).fill(-1);
  nodes.forEach((node, i) => {
    for (const c of node.children ?? []) parentOf[c] = i;
  });

  // WORLD rest orientation per node = product of LOCAL rests from the root
  // down (parent-first). This is the bone's bind orientation in the glTF
  // scene frame — exactly what the BVH rig lacks (it is world-aligned).
  // Resolved per-node up the full chain, so node ordering doesn't matter.
  const worldRest = new Array(nodes.length);
  const resolveWorld = (i) => {
    if (worldRest[i]) return worldRest[i];
    const p = parentOf[i];
    const q = p === -1
      ? localRest[i].clone()
      : resolveWorld(p).clone().multiply(localRest[i]);
    worldRest[i] = q;
    return q;
  };
  nodes.forEach((_, i) => resolveWorld(i));

  // Precompute the per-bone conjugation operator P = C · Wrest[parent] and the
  // source bind inverse, so the per-frame loop is just two quaternion products.
  const xform = new Map();
  nodes.forEach((node, i) => {
    if (!node.name || !UAL1_TO_RUTH[node.name]) return;
    const p = parentOf[i];
    const wrestParent = p === -1 ? _IDENT : worldRest[p];
    const P = _C.clone().multiply(wrestParent);
    xform.set(node.name, {
      P,
      Pinv: P.clone().invert(),
      restInv: localRest[i].clone().invert(),
    });
  });

  // Root-motion descriptor for the pelvis translation track. The pelvis node's
  // translation lives in its parent (root) authored Z-up frame, so the same P
  // operator that re-frames its rotation also re-frames the translation delta.
  // We scale source units → Ruth units by the pelvis-height ratio and add the
  // result to Ruth's own rest pelvis position (delta-from-bind, so the figure
  // stays planted at rest and only the motion carries over).
  let pelvisPos = null;
  const pelvisX = xform.get('pelvis');
  const pelvisNode = nodes.find((n) => n.name === 'pelvis');
  const ruthRest = avatar?.parts?.body?.rest?.get('mPelvis');
  const t0 = pelvisNode?.translation;
  if (pelvisX && ruthRest && t0 && t0[2] > 1e-4) {
    pelvisPos = {
      P: pelvisX.P,                                  // root-local → Ruth frame
      t0: new THREE.Vector3(t0[0], t0[1], t0[2]),    // source bind translation
      scale: avatar.pelvisRestZ / t0[2],             // source → Ruth body scale
      restP: ruthRest.p.clone(),                     // Ruth rest pelvis position
    };
  }
  return { xform, pelvisPos };
}

// ---- retargeting internals -------------------------------------------

// glTF → Ruth coordinate-frame change, same as BVH retargeting.
// glTF uses Y-up; Ruth uses Z-up +X forward (Second Life). The source rig's
// own Z-up→Y-up tilt lives in its `root` node and is already folded into each
// bone's Wrest, so C only does the final scene-frame swap.
const _C = new THREE.Quaternion()
  .setFromEuler(new THREE.Euler(0, 0, Math.PI / 2))
  .multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.PI / 2, 0, 0)));
const _IDENT = new THREE.Quaternion();

// Natural anatomical Bento hand poses in Ruth2 bone-local space (+X fwd, +Y left, +Z up).
// Left fingers curl inward with -X rotation; right fingers curl inward with +X rotation.
// Left thumb rests/curls inward with -Z yaw & -X flex; right thumb with +Z yaw & +X flex.
// UAL1's Idle/Walk/Run clips bake a stubby 232° clenched combat fist with an inverted thumb_03
// axis that hyper-extends Ruth2's Bento thumb ~87° backwards and pushes fingertips through the palm.
const RELAXED_HAND_ANIMS = new Set([
  'Idle_Loop', 'Idle_Talking_Loop', 'Walk_Loop', 'Walk_Formal_Loop',
  'Walk_Carry_Loop', 'Crouch_Idle_Loop', 'Crouch_Fwd_Loop',
]);
const ATHLETIC_HAND_ANIMS = new Set([
  'Jog_Fwd_Loop', 'Sprint_Loop',
]);

// Per-finger relaxed natural cascade (radians): [proximal, middle, distal]
const RELAXED_CURL = {
  Index:  [0.24, 0.34, 0.20],
  Middle: [0.32, 0.44, 0.26],
  Ring:   [0.40, 0.54, 0.32],
  Pinky:  [0.48, 0.62, 0.38],
};
// Athletic runner's loose curl (comfortable, never clips through palm)
const ATHLETIC_CURL = {
  Index:  [0.58, 0.72, 0.44],
  Middle: [0.66, 0.80, 0.50],
  Ring:   [0.74, 0.88, 0.54],
  Pinky:  [0.82, 0.94, 0.58],
};
// Natural relaxed / athletic thumb opposition:
// In Ruth2 left hand (+X fwd, +Y out along fingers, -Z palm), +Z yaw swings thumb inward toward
// index finger and -X flex curls thumb gently down toward the palm!
const THUMB_POSE = {
  relaxed: [
    [-0.36, 0.10, 0.42],  // Thumb1: rested naturally alongside index knuckle
    [-0.18, 0.05, 0.20],  // Thumb2: soft inward bend
    [-0.12, 0.04, 0.14],  // Thumb3: gentle natural tip
  ],
  athletic: [
    [-0.46, 0.14, 0.56],
    [-0.26, 0.08, 0.30],
    [-0.20, 0.06, 0.22],
  ],
};

const _handEuler = new THREE.Euler(0, 0, 0, 'XYZ');
const _handQuat = new THREE.Quaternion();

function _makeNaturalHandQuat(ruthName, mode) {
  const isLeft = ruthName.endsWith('Left');
  const sideSign = isLeft ? 1 : -1;

  const thumbMatch = /^mHandThumb([123])(Left|Right)$/.exec(ruthName);
  if (thumbMatch) {
    const j = parseInt(thumbMatch[1], 10) - 1;
    const [rx, ry, rz] = THUMB_POSE[mode][j];
    // Left thumb: -X flex, +Y dip, -Z inward yaw; Right thumb mirrors X & Z!
    _handEuler.set(rx * sideSign, ry, rz * sideSign, 'XYZ');
    return _handQuat.setFromEuler(_handEuler).clone();
  }

  const fingerMatch = /^mHand(Index|Middle|Ring|Pinky)([123])(Left|Right)$/.exec(ruthName);
  if (fingerMatch) {
    const finger = fingerMatch[1];
    const j = parseInt(fingerMatch[2], 10) - 1;
    const curl = (mode === 'athletic' ? ATHLETIC_CURL : RELAXED_CURL)[finger][j];
    // Subtle natural splay on proximal knuckle so fingers don't collide
    const splayMap = { Index: 0.04, Middle: 0.0, Ring: -0.03, Pinky: -0.07 };
    const splay = j === 0 ? splayMap[finger] * sideSign : 0;
    // Left finger curls inward around -X; right finger curls inward around +X
    _handEuler.set(-curl * sideSign, 0, splay, 'XYZ');
    return _handQuat.setFromEuler(_handEuler).clone();
  }
  return null;
}

function _retargetGltfClip(glbAnim, { xform, pelvisPos }) {
  // glTF clip tracks: name = "nodeName.quaternion" (property)
  // We need to re-key them as "ruthBoneName.quaternion" and remap quaternions.
  const tracks = [];
  const v = new THREE.Vector3();

  for (const track of glbAnim.tracks) {
    // Track name format: "boneName.quaternion" (glTF convention)
    const dotIdx = track.name.lastIndexOf('.');
    const glbNodeName = dotIdx > 0 ? track.name.slice(0, dotIdx) : track.name;
    const prop = dotIdx > 0 ? track.name.slice(dotIdx + 1) : '';
    const ruthName = UAL1_TO_RUTH[glbNodeName];
    if (!ruthName) continue; // unmapped (leaf node, root, etc.)

    // Pelvis root motion: re-frame the source translation delta and add it to
    // Ruth's rest pelvis position. Only the pelvis carries real translation;
    // every other bone's translation track is just its constant bone offset.
    // (GLTFLoader maps the glTF "translation" path to a ".position" track.)
    if (prop === 'position' && glbNodeName === 'pelvis') {
      if (!pelvisPos) continue; // no avatar pelvis data → keep pelvis at rest
      const values = new Float32Array(track.values.length);
      for (let i = 0; i < track.values.length; i += 3) {
        v.fromArray(track.values, i)                 // t (root-local)
          .sub(pelvisPos.t0)                         // Δ = t − bind
          .multiplyScalar(pelvisPos.scale)           // source → Ruth units
          .applyQuaternion(pelvisPos.P)              // root-local → Ruth frame
          .add(pelvisPos.restP);                     // + Ruth rest position
        v.toArray(values, i);
      }
      tracks.push(new THREE.VectorKeyframeTrack(
        'mPelvis.position',
        Array.isArray(track.times) ? new Float32Array(track.times) : track.times,
        values,
      ));
      continue;
    }

    const x = xform.get(glbNodeName);
    if (!x) continue; // unmapped or missing rest data

    if (prop === 'quaternion') {
      // Check if this is a Bento hand/finger bone on a UAL1 clip with static hyper-curled combat fists
      // or inverted thumb hyper-extension. Replace static fist tracks with natural anatomical hand pose,
      // and sanitize thumb/finger extremes on all other clips so thumbs never bend backwards.
      const isFinger = ruthName.startsWith('mHand');
      const handMode = isFinger
        ? (RELAXED_HAND_ANIMS.has(glbAnim.name) ? 'relaxed'
          : ATHLETIC_HAND_ANIMS.has(glbAnim.name) ? 'athletic' : null)
        : null;

      const values = new Float32Array(track.values.length);
      if (handMode) {
        const natQ = _makeNaturalHandQuat(ruthName, handMode);
        if (natQ) {
          for (let i = 0; i < track.values.length; i += 4) {
            natQ.toArray(values, i);
          }
          tracks.push(new THREE.QuaternionKeyframeTrack(
            `${ruthName}.quaternion`,
            Array.isArray(track.times) ? new Float32Array(track.times) : track.times,
            values,
          ));
          continue;
        }
      }

      // Delta-from-bind retarget. The source track holds the FULL local
      // rotation f (which equals the bind rotation at rest), so:
      //   Δ = f · restSrc⁻¹          — motion relative to bind, in parent frame
      //   local_ruth = P · Δ · P⁻¹   — re-express in Ruth's (world-aligned) frame
      // where P = C · Wrest[parent]. At the source bind pose Δ = identity, so
      // Ruth falls back to its own natural rest. For a world-aligned source
      // (Wrest = restSrc = identity) this collapses to the BVH formula C·f·C⁻¹.
      const isThumb = ruthName.startsWith('mHandThumb');
      const isLeft = ruthName.endsWith('Left');
      for (let i = 0; i < track.values.length; i += 4) {
        _qTmp.fromArray(track.values, i);  // f
        _qTmp.multiply(x.restInv);         // Δ = f · restSrc⁻¹
        _qTmp.premultiply(x.P).multiply(x.Pinv); // P · Δ · P⁻¹
        // Clamp out UAL1 thumb hyper-extension & extreme finger over-curl on non-preset clips too
        if (isThumb) {
          _handEuler.setFromQuaternion(_qTmp, 'XYZ');
          const s = isLeft ? 1 : -1;
          // Prevent thumb from ever bending backwards (+Z for left, -Z for right)
          if (_handEuler.z * s > 0.12) _handEuler.z = -Math.min(Math.abs(_handEuler.z) * 0.45, 0.55) * s;
          _handEuler.x = THREE.MathUtils.clamp(_handEuler.x, -0.55, 0.55);
          _handEuler.y = THREE.MathUtils.clamp(_handEuler.y, -0.35, 0.35);
          _qTmp.setFromEuler(_handEuler);
        } else if (isFinger) {
          _handEuler.setFromQuaternion(_qTmp, 'XYZ');
          const s = isLeft ? 1 : -1;
          // Clamp finger flex to realistic human range [-1.05 rad inward .. +0.18 rad extension]
          const flex = -_handEuler.x * s;
          const clampedFlex = THREE.MathUtils.clamp(flex, -0.18, 1.05);
          _handEuler.x = -clampedFlex * s;
          _handEuler.y = THREE.MathUtils.clamp(_handEuler.y, -0.20, 0.20);
          _handEuler.z = THREE.MathUtils.clamp(_handEuler.z, -0.25, 0.25);
          _qTmp.setFromEuler(_handEuler);
        }
        _qTmp.toArray(values, i);
      }
      tracks.push(new THREE.QuaternionKeyframeTrack(
        `${ruthName}.quaternion`,
        Array.isArray(track.times) ? new Float32Array(track.times) : track.times,
        values,
      ));
    }
  }

  if (tracks.length === 0) return null;
  return new THREE.AnimationClip(glbAnim.name, glbAnim.duration, tracks);
}
