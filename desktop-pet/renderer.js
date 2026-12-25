// 桌宠渲染进程：按 URL 里的宠物目录名加载对应素材（glb、贴图、动作与语音配置），播放待机/点击/右键菜单动作，处理拖拽与右键菜单。
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

// 未捕获的异常打到控制台，带 --log 跑自检时能在日志里看到
window.addEventListener('error', (event) => console.error('页面异常：' + (event.error?.stack || event.message)));
window.addEventListener('unhandledrejection', (event) => console.error('未处理拒绝：' + (event.reason?.stack || event.reason)));

// 主进程通过 ?pet=宠物目录名 指定本次加载哪只宠物，素材都从 pet://assets/<宠物目录名>/ 下取
const PET_ID = new URLSearchParams(location.search).get('pet') || '';
const ASSETS = 'pet://assets/' + encodeURIComponent(PET_ID) + '/';
const FACE_COLS = 2;
const FACE_ROWS = 4;

// 游戏关卡真实光照参数（照搬查看器里的 UE 关卡数值）
const GAME_LIGHT = (() => {
  const pitch = THREE.MathUtils.degToRad(-37.7596);
  const yaw = THREE.MathUtils.degToRad(-41.1016);
  const ue = new THREE.Vector3(
    Math.cos(pitch) * Math.cos(yaw),
    Math.cos(pitch) * Math.sin(yaw),
    Math.sin(pitch),
  );
  return {
    keyDirection: new THREE.Vector3(ue.x, ue.z, ue.y).normalize(),
    keyIntensity: 3.14,
    skyColor: 0xb1b1b1,
    skyIntensity: 0.62354 * 1.5,
  };
})();

// 动作名 → 右键菜单显示名；pet.json 里出现未登记的新动作时去掉前缀直接展示
const CLIP_LABELS = {
  World_Idle: '待机',
  World_Walk: '走路',
  World_Run: '奔跑',
  Common_Alert: '警觉',
  Common_Anger: '生气',
  Common_Fear: '害怕',
  Common_Happy: '开心',
  Common_Relax: '放松',
  Common_Sad: '难过',
  Common_Shock: '受惊',
  Common_Show: '展示',
  Common_Sleep_Start: '入睡',
  Common_Sleep_Loop: '睡眠中',
  Common_Sleep_Stand: '站立睡眠',
  Common_Sleep_End: '醒来',
  Common_Stun: '眩晕',
};
const clipLabel = name => CLIP_LABELS[name] || name.replace(/^(World|Common)_/, '');

// 单击优先随机播放的 6 个情绪动作，宠物缺少某个时自动跳过
const PREFERRED_CLICK_CLIPS = ['Common_Happy', 'Common_Show', 'Common_Alert', 'Common_Shock', 'Common_Anger', 'Common_Sad'];
// 原地循环动作：走路/奔跑的步态循环本来是带 Root 前进位移的，去掉 Root.position 轨道后原地播放
const LOOP_CLIPS = new Set(['World_Walk', 'World_Run']);
// 右键菜单里排在最前的动作，其余情绪动作按 pet.json 里的分组顺序排在后面
const LEADING_MENU_CLIPS = ['World_Idle', 'World_Walk', 'World_Run'];
// 情绪动作在 pet.json 里的分组名
const EMOTION_GROUP = '待机、情绪与睡眠';
// 动作对应的表情格号（0 平静，1 微笑，2 惊讶，3 生气，4 放松，5 哭哭，6 警觉，7 眩晕）
const CLIP_FACE = [
  [/^Common_Happy/i, 1],
  [/^Common_Shock/i, 2],
  [/^Common_Anger/i, 3],
  [/^Common_Relax|Sleep/i, 4],
  [/^Common_Sad/i, 5],
  [/^Common_Alert|Fear/i, 6],
  [/^Common_Stun/i, 7],
];

// 两路音频：语音（Pet_Vo_*）与音效（Pet_Action_*），和站点一致，各通道同一时间只播一条
const voiceAudio = new Audio();
const sfxAudio = new Audio();
for (const audio of [voiceAudio, sfxAudio]) {
  audio.preload = 'auto';
  audio.addEventListener('error', () => console.warn(`音频加载失败：${audio.src}`));
}

// 播放动作对应的语音与音效：clips[动作名] 列出事件名，每个事件有若干条音频随机选一条
function playClipSound(pet, clipName) {
  voiceAudio.pause();
  sfxAudio.pause();
  const events = pet.audio?.events || {};
  for (const eventName of pet.audio?.clips?.[clipName] || []) {
    const files = (events[eventName] || []).map(item => (typeof item === 'string' ? item : item?.file)).filter(Boolean);
    if (!files.length) continue;
    const file = files[Math.floor(Math.random() * files.length)];
    const audio = eventName.startsWith('Pet_Vo_') ? voiceAudio : sfxAudio;
    audio.src = ASSETS + file;
    audio.playbackRate = 1;
    audio.play()
      .then(() => console.log(`声音 → ${eventName}（${file}）`))
      .catch(error => console.warn(`声音播放失败 ${file}：${error.message}`));
  }
}

// 按 pet.json 的材质描述创建 Three.js 材质：身体走彩绘无光照，眼睛/嘴走表情图集
async function buildMaterials(pet, texLoader) {
  const materials = new Map();
  for (const spec of pet.materials) {
    const material = await createSlotMaterial(spec, pet, texLoader);
    material.name = spec.parents?.[0] || spec.slot;
    materials.set(spec.slot, material);
  }
  return materials;
}

// 按单个材质槽的 family 建材质：眼睛/嘴是 2x4 表情图集（Basic + alphaTest），其余走身体材质；
// 贴图优先取 pet.shiny 里的异色版本（本模型即粉色帽兜 + 青绿眼睛）
async function createSlotMaterial(spec, pet, texLoader) {
  const isFace = /M_P_Eyes/.test(spec.family);
  const texKey = isFace ? 'EyeTex' : (spec.textures.BaseTex ? 'BaseTex' : 'MainTex');
  const texture = await texLoader.loadAsync(ASSETS + (pet.shiny?.[spec.slot]?.[texKey] || spec.textures[texKey]));
  texture.flipY = false; // glTF 的 UV 原点在左上角，与站点查看器保持一致
  texture.anisotropy = 4;
  texture.colorSpace = THREE.SRGBColorSpace; // 与站点 loadMap(..., true) 一致按 sRGB 解码，否则眼睛/嘴会被当线性贴图提亮泛白
  if (isFace) {
    texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    const material = new THREE.MeshBasicMaterial({
      map: texture, transparent: true, alphaTest: 0.333, side: THREE.DoubleSide, toneMapped: false,
    });
    material.userData.isFace = true;
    return material;
  }
  const material = new THREE.MeshStandardMaterial({
    map: texture, metalness: 0, roughness: 0.72, side: THREE.DoubleSide, vertexColors: false,
  });
  if (isPaintedUnlit(spec)) applyPaintedUnlit(material, spec);
  return material;
}

// 导出元数据把这类自定义 NPR 身体标成 MSM_Unlit：父链带 NoMetal（或只挂 M_P_Object 基类）时按站点规则走彩绘着色
function isPaintedUnlit(spec) {
  const baseChain = (spec.parents || []).slice(1).every(name => ['MI_P_Object', 'MI_P_Object_NoMetal', 'M_P_Object'].includes(name));
  return spec.rootDefaults?.shadingModel === 'MSM_Unlit'
    && (/NoMetal/.test((spec.parents || []).join(' ')) || baseChain);
}

// 读材质标量/颜色，缺省回退到站点查看器的默认值
const scalarOf = (spec, name, fallback) => {
  const value = spec.scalars?.[name];
  return value !== undefined && value !== null && Number.isFinite(Number(value)) ? Number(value) : fallback;
};
const colorOf = (spec, name, fallback) => {
  const value = spec.colors?.[name];
  if (!value) return new THREE.Color(...fallback);
  return new THREE.Color(value[0] ?? fallback[0], value[1] ?? fallback[1], value[2] ?? fallback[2]);
};

// 移植站点 family.js 的 paintedUnlit 着色（BOX_PAINTED_UNLIT）：
// 不吃 PBR 光照，用贴图本色 + 底部暖色带 + 轮廓压暗 + 边缘光，还原查看器里明快的彩绘观感
function applyPaintedUnlit(material, spec) {
  material.toneMapped = false;
  const uniforms = {
    lineIntensity: { value: scalarOf(spec, 'Emitter Intensity', 0) },
    lineColor: { value: new THREE.Color(1, 1, 1) },
    rimIntensity: { value: scalarOf(spec, 'Rim Intensity', 0) },
    rimPower: { value: scalarOf(spec, 'Rim Power', 0.4) },
    rimLight: { value: colorOf(spec, 'Rim LightColor', [0.73, 0.73, 0.73]) },
    rimDark: { value: colorOf(spec, 'Rim DarkColor', [0.65, 0.56, 0.78]) },
  };
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.fragmentShader = [
      '#define BOX_PAINTED_UNLIT 1',
      'uniform float lineIntensity;',
      'uniform vec3 lineColor;',
      'uniform float rimIntensity;',
      'uniform float rimPower;',
      'uniform vec3 rimLight;',
      'uniform vec3 rimDark;',
      'float boxLine = 0.0;',
    ].join('\n') + '\n' + shader.fragmentShader
      // 贴图 alpha 通道当描边线条，轻微提亮
      .replace('#include <map_fragment>', `#include <map_fragment>
#ifdef USE_MAP
  vec4 boxBase = texture2D(map, vMapUv);
  boxLine = boxBase.a;
#endif
  diffuseColor.rgb += lineColor * boxLine * 0.08;`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
  totalEmissiveRadiance += lineColor * boxLine * lineIntensity;`)
      // 边缘光：按视角法线与 Rim Power 收边
      .replace('#include <dithering_fragment>', `#include <dithering_fragment>
float boxRimFacing = clamp(abs(dot(normal, normalize(vViewPosition))), 0.0, 1.0);
float boxRimTerm = pow(1.0 - boxRimFacing, max(1.0 - rimPower, 0.05));
gl_FragColor.rgb += mix(rimDark, rimLight, boxRimFacing) * boxRimTerm * rimIntensity * 0.25;`)
      // 用彩绘近似替换 PBR 输出：底部偏暖色带 + 贴图提亮去灰 + 轮廓压暗
      .replace('#include <opaque_fragment>', `vec3 boxLitLight = outgoingLight;
float boxKey = normal.y;
#if NUM_DIR_LIGHTS > 0
  boxKey = mix(boxKey, dot(normal, directionalLights[0].direction), 0.38);
#endif
float boxShade = 1.0 - smoothstep(-0.35, -0.12, boxKey);
vec3 boxBand = mix(vec3(1.0), vec3(0.78, 0.74, 0.69), boxShade);
float boxLuma = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722));
vec3 boxPaint = clamp(mix(vec3(boxLuma), diffuseColor.rgb, 1.052), 0.0, 1.0);
outgoingLight = mix(boxPaint * boxBand, boxLitLight, 0.055);
float boxView = abs(dot(normal, normalize(vViewPosition)));
outgoingLight *= mix(0.20, 1.0, smoothstep(0.025, 0.105, boxView));
#include <opaque_fragment>`);
  };
  material.customProgramCacheKey = () => 'box-family-object-painted-v2';
}

// UE 网格会把镜像的 UV 岛放进相邻瓦片，u/v 超出 0..1 的轴必须用 RepeatWrapping 平铺采样，
// 否则会被 Clamp 压到贴图边缘——本模型的右耳和右半身 UV 都在 u>1，漏了会左右颜色不一致
function fitBaseSampler(material, uv) {
  if (!material?.map || material.userData.isFace) return;
  let axes = 0;
  for (let i = 0; i < uv.count && axes !== 3; i++) {
    const u = uv.getX(i), v = uv.getY(i);
    if (u < 0 || u > 1) axes |= 1;
    if (v < 0 || v > 1) axes |= 2;
  }
  if ((axes & 1) && material.map.wrapS === THREE.ClampToEdgeWrapping) material.map.wrapS = THREE.RepeatWrapping;
  if ((axes & 2) && material.map.wrapT === THREE.ClampToEdgeWrapping) material.map.wrapT = THREE.RepeatWrapping;
}

// 量出每个表情网格的 UV 压在图集哪一格，换表情时据此平移纹理
function collectFaceParts(root) {
  const parts = [];
  const seen = new Set();
  root.traverse((node) => {
    if (!node.isMesh) return;
    for (const material of (Array.isArray(node.material) ? node.material : [node.material])) {
      if (!material?.userData?.isFace || seen.has(material)) continue;
      seen.add(material);
      const uv = node.geometry.attributes.uv;
      let u0 = Infinity, v0 = Infinity, u1 = -Infinity, v1 = -Infinity;
      for (let i = 0; i < uv.count; i++) {
        const u = uv.getX(i), v = uv.getY(i);
        if (u < u0) u0 = u;
        if (u > u1) u1 = u;
        if (v < v0) v0 = v;
        if (v > v1) v1 = v;
      }
      // 只有 UV 落在单格内的才是图集式表情（本模型 Mh 嘴、Es 眼都是）
      if (u1 - u0 <= (1 / FACE_COLS) * 1.24 && v1 - v0 <= (1 / FACE_ROWS) * 1.36) {
        parts.push({ texture: material.map, col: Math.round(u0 * FACE_COLS), row: Math.round(v0 * FACE_ROWS) });
      }
    }
  });
  return parts;
}

// 切换表情：把每个表情纹理偏移到目标格
function setFace(parts, index) {
  const col = index % FACE_COLS;
  const row = Math.floor(index / FACE_COLS);
  for (const part of parts) {
    part.texture.offset.set((col - part.col) / FACE_COLS, (row - part.row) / FACE_ROWS);
    part.texture.updateMatrix();
  }
}

// 动作名 → 表情格号
function faceForClip(name) {
  for (const [pattern, index] of CLIP_FACE) if (pattern.test(name)) return index;
  return 0;
}

// 复制一份去掉 Root 前进位移轨道的动画，循环播放时角色留在原地
function stripRootMotion(clip) {
  const tracks = clip.tracks.filter(track => track.name !== 'Root.position');
  return new THREE.AnimationClip(clip.name, clip.duration, tracks);
}

// 模型按 modelScale 缩放后，用相机把它完整框进窗口，四周留出边距
function framePet(root, pet, camera) {
  root.scale.setScalar(Number(pet.scale?.modelScale) || 1);
  root.updateMatrixWorld(true);
  root.traverse((node) => { if (node.isSkinnedMesh) node.skeleton.update(); });
  const box = new THREE.Box3().setFromObject(root, true);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const halfTan = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
  const distance = Math.max(
    (size.y / 2) / halfTan,
    (size.x / 2) / (halfTan * Math.max(camera.aspect, 0.2)),
    0.05,
  ) * 1.16 + size.z / 2;
  camera.position.set(center.x, center.y, center.z + distance);
  camera.lookAt(center.x, center.y, center.z);
  camera.near = Math.max(distance / 200, 0.002);
  camera.far = distance * 40;
  camera.updateProjectionMatrix();
  console.log(`模型尺寸 ${size.x.toFixed(2)} x ${size.y.toFixed(2)} x ${size.z.toFixed(2)}，相机距离 ${distance.toFixed(2)}`);
}

// 画布尺寸跟随窗口，同步相机长宽比
function resize(renderer, camera, canvas) {
  const width = canvas.clientWidth;
  const height = Math.max(canvas.clientHeight, 1);
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
}

// 透明区域鼠标穿透：转发来的 mousemove 更新光标位置，渲染后取该像素 alpha 判断是否压在角色上；
// 压在角色上才让窗口接收鼠标，透明角落恢复穿透，点击直接落到桌面上
function createClickThrough(canvas, renderer) {
  const gl = renderer.getContext();
  const pixel = new Uint8Array(4);
  let cursor = null;      // 光标在窗口内的 CSS 像素坐标
  let pressed = false;    // 按住（点击/拖拽）期间不切换穿透，避免中途被放行
  let needSample = false;
  let ignoring = true;    // 主进程建窗时已设为穿透，与这里保持一致

  const pushIgnore = (ignore) => {
    if (ignore === ignoring) return;
    ignoring = ignore;
    window.petBridge.setIgnore(ignore);
    console.log(ignore ? '光标离开角色 → 恢复穿透' : '光标压在角色上 → 接收鼠标');
  };

  window.addEventListener('mousemove', (event) => {
    cursor = { x: event.clientX, y: event.clientY };
    needSample = true;
  });
  // 光标移出窗口：恢复穿透，否则光标再进来时收不到转发的 mousemove
  window.addEventListener('mouseleave', () => {
    cursor = null;
    needSample = false;
    if (!pressed) pushIgnore(true);
  });

  return {
    setPressed(value) {
      pressed = value;
      if (!value) needSample = true;
    },
    // 必须在 renderer.render 之后的同一帧调用：默认帧缓冲不保留，渲染完立刻读才拿得到 alpha
    sample() {
      if (!needSample || !cursor || pressed) return;
      needSample = false;
      const dpr = renderer.getPixelRatio();
      const px = Math.floor(cursor.x * dpr);
      const py = Math.floor((canvas.clientHeight - cursor.y) * dpr); // WebGL 原点在左下角
      if (px < 0 || py < 0 || px >= gl.drawingBufferWidth || py >= gl.drawingBufferHeight) {
        pushIgnore(true);
        return;
      }
      gl.readPixels(px, py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      pushIgnore(pixel[3] < 16);
    },
  };
}

// 绑定鼠标交互：按住拖动窗口，原地单击播动作，右键弹菜单
function bindInput(canvas, onClick, clickThrough) {
  const bridge = window.petBridge;
  let press = null; // { x, y, dragging }

  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    canvas.setPointerCapture(event.pointerId);
    press = { x: event.screenX, y: event.screenY, dragging: false };
    clickThrough.setPressed(true);
    bridge.dragStart();
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!press) return;
    if (!press.dragging && Math.hypot(event.screenX - press.x, event.screenY - press.y) > 5) {
      press.dragging = true;
      canvas.classList.add('dragging');
    }
    // 窗口移动由主进程按系统光标位置计算，这里只负责通知
    if (press.dragging) bridge.dragMove();
  });
  const finish = (event) => {
    if (!press) return;
    const wasDrag = press.dragging;
    press = null;
    canvas.classList.remove('dragging');
    clickThrough.setPressed(false);
    bridge.dragEnd();
    if (!wasDrag && event.type === 'pointerup') onClick();
  };
  canvas.addEventListener('pointerup', finish);
  canvas.addEventListener('pointercancel', finish);
  window.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    bridge.showMenu();
  });
}

// 按 glb 里实际存在的动作和 pet.json 的分组信息，算出待机、循环、单击与右键菜单动作
function planPetActions(pet, animations) {
  const animationNames = animations.map(clip => clip.name);
  const available = new Set(animationNames);
  const idleClip = available.has('World_Idle')
    ? 'World_Idle'
    : (animationNames.find(name => /idle/i.test(name)) || animationNames[0] || '');
  if (!idleClip) throw new Error('模型里没有可用动作');
  const loopClips = [];
  const groupClips = (pet.clips || [])
    .filter(item => item.group === EMOTION_GROUP && available.has(item.name))
    .map(item => item.name);
  const emotionClips = groupClips.length
    ? groupClips
    : animationNames.filter(name => /^Common_/i.test(name));
  // 循环动作：走路/奔跑，加上情绪分组里名字以 _Loop 结尾的循环片段（例如睡眠循环）
  for (const name of animationNames) {
    if (LOOP_CLIPS.has(name) || (emotionClips.includes(name) && /_loop$/i.test(name))) loopClips.push(name);
  }

  // 菜单顺序：待机、走路、奔跑在最前，其余情绪动作按 pet.json 里的顺序排后面
  const menuClips = [];
  const addMenuClip = (name) => {
    if (available.has(name) && !menuClips.includes(name)) menuClips.push(name);
  };
  addMenuClip(idleClip);
  for (const name of LEADING_MENU_CLIPS) addMenuClip(name);
  for (const name of emotionClips) addMenuClip(name);
  // 没有任何情绪动作的极简宠物：把其余非循环动作也放进菜单
  if (menuClips.length === 1) {
    for (const name of animationNames) if (!loopClips.includes(name)) addMenuClip(name);
  }

  // 单击优先随机播放 PREFERRED_CLICK_CLIPS 里存在的动作，都没有时退回菜单里其他一次性动作
  const preferredClicks = PREFERRED_CLICK_CLIPS.filter(name => available.has(name));
  const clickClips = preferredClicks.length
    ? preferredClicks
    : menuClips.filter(name => name !== idleClip && !loopClips.includes(name));

  const durations = new Map(animations.map(clip => [clip.name, clip.duration]));
  const menuActions = menuClips.map(name => ({
    label: clipLabel(name),
    clip: name,
    loop: loopClips.includes(name),
    duration: Number((durations.get(name) || 0).toFixed(3)),
  }));
  return { idleClip, loopClips, clickClips, menuActions };
}

// 入口：加载模型与贴图，搭场景，绑定交互，启动渲染循环
async function main() {
  const pet = await (await fetch(ASSETS + 'pet.json')).json();
  const modelFile = (pet.model || 'model.glb').replace(/\.gz$/, '');
  const gltf = await new GLTFLoader().loadAsync(ASSETS + modelFile);
  const root = gltf.scene;
  const petActions = planPetActions(pet, gltf.animations);
  const { idleClip, loopClips, clickClips } = petActions;

  // glb 材质名 → pet.json 槽位（By / Mh / Es），换成按贴图重建的材质
  const materials = await buildMaterials(pet, new THREE.TextureLoader());
  const slotOf = name => pet.materials.find(spec =>
    spec.parents?.[0] === name || name?.endsWith('_' + spec.slot))?.slot;
  root.traverse((node) => {
    if (!node.isMesh) return;
    node.frustumCulled = false; // 蒙皮网格按静止包围球裁剪会在动作时整只消失
    if (Array.isArray(node.material)) node.material = node.material.map(m => materials.get(slotOf(m.name)) || m);
    else node.material = materials.get(slotOf(node.material.name)) || node.material;
    const uv = node.geometry.attributes.uv;
    if (uv) for (const material of (Array.isArray(node.material) ? node.material : [node.material])) fitBaseSampler(material, uv);
  });
  const faceParts = collectFaceParts(root);

  const canvas = document.getElementById('pet');
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setClearColor(0x000000, 0);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;

  const scene = new THREE.Scene();
  scene.add(root);
  scene.add(new THREE.HemisphereLight(GAME_LIGHT.skyColor, GAME_LIGHT.skyColor, GAME_LIGHT.skyIntensity));
  const keyLight = new THREE.DirectionalLight(0xffffff, GAME_LIGHT.keyIntensity);
  keyLight.position.copy(GAME_LIGHT.keyDirection).multiplyScalar(-12);
  scene.add(keyLight);

  const camera = new THREE.PerspectiveCamera(52, 1, 0.01, 100);
  resize(renderer, camera, canvas);
  framePet(root, pet, camera);

  // 动画：常驻待机动作，单击随机播一段一次性动作后淡回待机；右键菜单可任选动作（走路/奔跑原地循环）
  const mixer = new THREE.AnimationMixer(root);
  const loopSet = new Set(loopClips);
  const clipActions = new Map(gltf.animations.map(clip => [
    clip.name,
    mixer.clipAction(loopSet.has(clip.name) ? stripRootMotion(clip) : clip),
  ]));
  const idleAction = clipActions.get(idleClip);
  idleAction.play();
  let busy = false;
  let playingClip = '';

  // 播放动作：一次性动作播完回待机，走路/奔跑循环播放直到切换；source 写进日志方便自检
  const playAction = (name, source) => {
    const action = clipActions.get(name);
    if (!action || (busy && playingClip === name)) return;
    const looping = loopSet.has(name);
    const previous = busy ? clipActions.get(playingClip) : idleAction;
    busy = true;
    playingClip = name;
    action.reset();
    action.setLoop(looping ? THREE.LoopRepeat : THREE.LoopOnce, looping ? Infinity : 1);
    action.clampWhenFinished = !looping;
    action.play();
    previous.crossFadeTo(action, 0.15, false);
    setFace(faceParts, faceForClip(name));
    playClipSound(pet, name);
    console.log(`${source} → 播放 ${name}`);
  };

  // 结束当前动作并淡回待机（动作自然播完，或被菜单里的「待机」/另一个动作打断时调用）
  const backToIdle = (source) => {
    if (busy) {
      const current = clipActions.get(playingClip);
      // idle 被 fadeOut 后权重降到 0，three 会把 enabled 置 false，不 reset 就再也淡不回来
      idleAction.reset();
      current.crossFadeTo(idleAction, 0.2, false);
      setFace(faceParts, 0);
      busy = false;
      playingClip = '';
    }
    console.log(`${source} → 回到 ${idleClip}`);
  };

  mixer.addEventListener('finished', (event) => {
    if (!busy || event.action !== clipActions.get(playingClip)) return;
    backToIdle(`动作 ${playingClip} 结束`);
  });

  // 原地走路/奔跑循环时单击可打断并播随机动作；一次性动作播放中忽略连点
  const playRandomAction = () => {
    if (!clickClips.length) return;
    if (busy && !loopSet.has(playingClip)) return;
    playAction(clickClips[Math.floor(Math.random() * clickClips.length)], '点击');
  };

  // 右键菜单选动作：选「待机」立即淡回待机；选其他动作直接播放（会打断正在播的动作）
  const playMenuClip = (clip) => {
    if (!clip || clip === idleClip) {
      backToIdle('菜单');
      return;
    }
    playAction(clip, '菜单');
  };
  window.petBridge?.onPlayClip?.(playMenuClip);

  const clickThrough = createClickThrough(canvas, renderer);
  bindInput(canvas, playRandomAction, clickThrough);

  let lastFrame = performance.now();
  renderer.setAnimationLoop(() => {
    const now = performance.now();
    mixer.update(Math.min((now - lastFrame) / 1000, 0.05));
    lastFrame = now;
    renderer.render(scene, camera);
    clickThrough.sample();
  });
  console.log(`已加载宠物 ${PET_ID}：${pet.asset || modelFile}，共 ${gltf.animations.length} 段动作，菜单 ${petActions.menuActions.length} 项`);
  window.petBridge?.ready({
    petId: PET_ID,
    idleClip,
    actions: petActions.menuActions,
    clickClips,
    loopClips,
  });
}

main().catch((error) => {
  console.error('初始化失败：' + (error?.stack || error));
});
