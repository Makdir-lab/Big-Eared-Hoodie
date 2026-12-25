// Big-Eared Hoodie（大耳帽兜）桌宠主进程：透明置顶窗口、pet:// 资源协议、多宠物切换、拖拽移动、右键菜单与启动自检。
const { app, BrowserWindow, Menu, ipcMain, net, protocol, screen } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const APP_DIR = __dirname;
// 打包后素材随 extraResources 放在 resources/pets，开发时在仓库根目录 pets/
const PETS_DIR = app.isPackaged ? path.join(process.resourcesPath, 'pets') : path.join(__dirname, '..', 'pets');
const WIN_WIDTH = 360;
const WIN_HEIGHT = 250;

// 命令行参数，如 --capture=out.png、--test-input=目录、--log=run.log
// 打包后 argv 只有 [exe, ...参数]，开发时是 [electron, ., ...参数]，所以从索引 1 起筛 -- 开头的即可
const flags = Object.fromEntries(
  process.argv.slice(1).filter(arg => arg.startsWith('--')).map((arg) => {
    const eq = arg.indexOf('=');
    return eq < 0 ? [arg.slice(2), true] : [arg.slice(2, eq), arg.slice(eq + 1)];
  }),
);

// Windows 下 GUI 进程的 stdout 不可靠，带 --log 时把日志同步写到文件
if (flags.log) {
  const logFile = path.resolve(flags.log);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, '');
  const toFile = level => (...args) => fs.appendFileSync(logFile, `[${level}] ${args.join(' ')}\n`);
  console.log = toFile('log');
  console.error = toFile('error');
}

// 自定义协议要在 app ready 之前声明为安全上下文，页面才能 fetch 和加载图片
protocol.registerSchemesAsPrivileged([{
  scheme: 'pet',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
}]);

let win = null;
let drag = null; // 拖拽起点：{ cursorX, cursorY, winX, winY }
let ignoringMouse = true; // 与窗口当前的鼠标穿透状态保持一致，自检时用来打印
let rendererLogs = []; // 渲染进程日志，自检时用来断言点击/声音是否发生
const countLogs = prefix => rendererLogs.filter(line => line.startsWith(prefix)).length;
let currentPet = ''; // 当前宠物目录名，同时是“切换宠物”菜单的选中项
let petState = { petId: '', idleClip: '', actions: [], clickClips: [] }; // 渲染进程加载完宠物后上报，用来生成动作菜单和自检
let switchTestRunning = false; // --test-switch 会重载页面，确保切换流程只跑一次

// 自检带命令行参数运行，不读写用户的位置与宠物选择，避免测试污染真实状态
const isVerifyRun = () => Object.keys(flags).some(key => key !== 'log' && key !== 'pet');

// 读取上次拖拽保存的窗口位置；文件不存在或内容损坏时返回 null
function readSavedPosition() {
  try {
    const { x, y } = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'window-state.json'), 'utf8'));
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
  } catch { /* 首次启动还没有状态文件 */ }
  return null;
}

// 判断进程是否还活着，用来清理异常退出留下的多开记录
function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// 读出其他存活桌宠实例的位置，多开启动时据此错开，避免新窗口叠在已有角色身上
function liveInstancePositions() {
  try {
    const all = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'instances.json'), 'utf8'));
    return Object.entries(all)
      .filter(([pid]) => Number(pid) !== process.pid && isProcessAlive(Number(pid)))
      .map(([, pos]) => pos);
  } catch {
    return [];
  }
}

// 更新多开位置注册表：写入本实例位置（own 为 null 时移除本实例），顺带清掉已退出实例的记录
function writeInstances(own) {
  const live = {};
  try {
    for (const [pid, pos] of Object.entries(JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'instances.json'), 'utf8')))) {
      const id = Number(pid);
      if (id !== process.pid && isProcessAlive(id)) live[pid] = pos;
    }
  } catch { /* 第一次写入时注册表还不存在 */ }
  if (own) live[process.pid] = own;
  try {
    const file = path.join(app.getPath('userData'), 'instances.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(live));
  } catch (error) {
    console.warn('写入多开位置记录失败：' + error.message);
  }
}

// 拖拽结束后记住窗口位置，下次启动恢复
function rememberPosition() {
  if (!win || isVerifyRun()) return;
  const [x, y] = win.getPosition();
  try {
    const file = path.join(app.getPath('userData'), 'window-state.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ x, y }));
  } catch (error) {
    console.warn('保存窗口位置失败：' + error.message);
  }
  writeInstances({ x, y });
}

// 把窗口位置限制到某个显示器工作区内，完全不在任何显示器上时返回 null
function clampToDisplay(x, y) {
  const display = screen.getAllDisplays().find(({ workArea }) =>
    x + WIN_WIDTH > workArea.x && x < workArea.x + workArea.width
    && y + WIN_HEIGHT > workArea.y && y < workArea.y + workArea.height);
  if (!display) return null;
  const { workArea } = display;
  return {
    x: Math.min(Math.max(x, workArea.x), workArea.x + workArea.width - WIN_WIDTH),
    y: Math.min(Math.max(y, workArea.y), workArea.y + workArea.height - WIN_HEIGHT),
  };
}

// 默认位置：主屏右下角
function defaultPosition() {
  const { workArea } = screen.getPrimaryDisplay();
  return {
    x: workArea.x + workArea.width - WIN_WIDTH - 48,
    y: workArea.y + workArea.height - WIN_HEIGHT - 72,
  };
}

// 启动位置：优先恢复上次位置，否则回到默认右下角；与其他存活实例重叠时向左上错开
function pickStartPosition() {
  const saved = readSavedPosition();
  let pos = (saved && clampToDisplay(saved.x, saved.y)) || defaultPosition();
  const live = liveInstancePositions();
  for (let step = 0; step < 12 && live.some(p => Math.abs(p.x - pos.x) < 24 && Math.abs(p.y - pos.y) < 24); step++) {
    pos = clampToDisplay(pos.x - 36, pos.y - 36) || pos;
  }
  return pos;
}

// 开发时 electron.exe 直接启动不了帽兜，启动项要带上应用目录；打包后 exe 自身就是桌宠
const loginArgs = () => (app.isPackaged ? [] : [APP_DIR]);

// 查询当前是否已开启开机自启
function isLoginEnabled() {
  return app.getLoginItemSettings({ path: process.execPath, args: loginArgs() }).openAtLogin;
}

// 设置开机自启（写入 Windows 启动项）
function setLoginEnabled(enabled) {
  app.setLoginItemSettings({ openAtLogin: enabled, path: process.execPath, args: loginArgs() });
  console.log(`开机自启 → ${enabled ? '开启' : '关闭'}`);
}

// 列出 pets 目录下所有含 pet.json 的宠物目录名，新宠物放进去就会自动出现在切换菜单
function listPets() {
  try {
    return fs.readdirSync(PETS_DIR, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && fs.existsSync(path.join(PETS_DIR, entry.name, 'pet.json')))
      .map(entry => entry.name)
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));
  } catch {
    return [];
  }
}

// 读取 userData/settings.json，目前只保存上次选中的宠物
function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8')) || {};
  } catch {
    return {};
  }
}

// 合并写入设置文件
function writeSettings(patch) {
  try {
    const file = path.join(app.getPath('userData'), 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...readSettings(), ...patch }));
  } catch (error) {
    console.warn('保存设置失败：' + error.message);
  }
}

// 启动宠物：--pet 参数优先，其次上次切换保存的选择，都没有时用大耳帽兜（或目录里第一只）
function pickInitialPet() {
  const pets = listPets();
  for (const candidate of [flags.pet, readSettings().pet]) {
    if (typeof candidate === 'string' && pets.includes(candidate)) return candidate;
  }
  return pets.includes('大耳帽兜') ? '大耳帽兜' : (pets[0] || '');
}

// 切换宠物：记住选择并让渲染进程按新宠物目录重新加载，切换时先恢复整窗穿透
function switchPet(name) {
  if (!name || name === currentPet || !listPets().includes(name)) return;
  currentPet = name;
  petState = { petId: '', idleClip: '', actions: [], clickClips: [] };
  if (!isVerifyRun()) writeSettings({ pet: name });
  console.log(`切换宠物 → ${name}`);
  if (!win) return;
  ignoringMouse = true;
  win.setIgnoreMouseEvents(true, { forward: true });
  win.loadURL('pet://app/index.html?pet=' + encodeURIComponent(currentPet));
}

// 把 pet://app/... 与 pet://assets/... 映射到磁盘文件，越出根目录的路径一律拒绝
function resolvePetFile(requestUrl) {
  const { host, pathname } = new URL(requestUrl);
  const root = host === 'app' ? APP_DIR : host === 'assets' ? PETS_DIR : null;
  if (!root) return null;
  const file = path.normalize(path.join(root, decodeURIComponent(pathname)));
  if (file !== root && !file.startsWith(root + path.sep)) return null;
  return file;
}

// 注册 pet:// 协议处理器，直接用 net.fetch 读本地文件
function registerPetProtocol() {
  protocol.handle('pet', (request) => {
    const file = resolvePetFile(request.url);
    if (!file) return new Response('Forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });
}

// 创建透明、无边框、置顶的桌宠窗口，默认停在主屏右下角
function createWindow() {
  win = new BrowserWindow({
    width: WIN_WIDTH,
    height: WIN_HEIGHT,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(APP_DIR, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setAlwaysOnTop(true, 'floating');
  const start = isVerifyRun() ? defaultPosition() : pickStartPosition();
  win.setPosition(start.x, start.y);
  console.log(`窗口位置 (${start.x}, ${start.y})`);
  if (!isVerifyRun()) writeInstances(start);
  win.webContents.on('console-message', (event) => {
    console.log('[renderer]', event.message);
    rendererLogs.push(event.message);
  });
  currentPet = pickInitialPet();
  console.log(`启动宠物 ${currentPet}`);
  win.loadURL('pet://app/index.html?pet=' + encodeURIComponent(currentPet));
  // 初始整窗穿透：光标移到角色不透明像素上时，渲染进程会通知恢复交互
  win.setIgnoreMouseEvents(true, { forward: true });
}

// 构建右键菜单：动作列表（由渲染进程按 pet.json 生成）+ 切换宠物 + 开机自启 + 退出
function buildPetMenu() {
  const pets = listPets();
  return Menu.buildFromTemplate([
    ...petState.actions.map(({ label, clip }) => ({
      label,
      click: () => {
        console.log(`菜单选择动作：${label}（${clip}）`);
        if (win) win.webContents.send('pet:play-clip', clip);
      },
    })),
    { type: 'separator' },
    {
      label: '切换宠物',
      submenu: pets.map(name => ({
        label: name,
        type: 'radio',
        checked: name === currentPet,
        click: () => switchPet(name),
      })),
    },
    { type: 'separator' },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: isLoginEnabled(),
      click: (item) => setLoginEnabled(item.checked),
    },
    { type: 'separator' },
    { label: '退出桌宠', click: () => app.quit() },
  ]);
}

// 处理渲染进程发来的拖拽、右键菜单、就绪消息
function registerIpc() {
  // 拖拽用系统光标位置算位移，不依赖页面事件坐标，高 DPI 下也准确
  ipcMain.on('pet:drag-start', () => {
    const [winX, winY] = win.getPosition();
    const cursor = screen.getCursorScreenPoint();
    drag = { cursorX: cursor.x, cursorY: cursor.y, winX, winY };
  });
  ipcMain.on('pet:drag-move', () => {
    if (!drag) return;
    const cursor = screen.getCursorScreenPoint();
    win.setPosition(
      Math.round(drag.winX + cursor.x - drag.cursorX),
      Math.round(drag.winY + cursor.y - drag.cursorY),
    );
  });
  ipcMain.on('pet:drag-end', () => {
    // 只有真的拖动了窗口才记位置，单纯单击不写盘
    const [x, y] = win.getPosition();
    const moved = !!drag && (x !== drag.winX || y !== drag.winY);
    drag = null;
    if (moved) rememberPosition();
  });
  ipcMain.on('pet:menu', () => {
    console.log('弹出右键菜单');
    buildPetMenu().popup({ window: win });
  });
  // 渲染进程按光标下像素的透明度切换鼠标穿透；forward 让穿透期间仍能收到 mousemove
  ipcMain.on('pet:set-ignore', (event, ignore) => {
    if (!win) return;
    ignoringMouse = !!ignore;
    win.setIgnoreMouseEvents(ignoringMouse, { forward: true });
    console.log(ignoringMouse ? '窗口设为鼠标穿透' : '窗口设为可交互');
  });
  ipcMain.on('pet:ready', (event, info) => {
    if (info && info.petId === currentPet) petState = info;
    console.log(`宠物就绪：${info?.petId}，动作 ${info?.actions?.length ?? 0} 个`);
    if (switchTestRunning) return; // 切换自检里页面会重载，由等待逻辑继续驱动
    onPetReady().catch((error) => {
      console.error('自检失败', error);
      app.quit();
    });
  });
}

// ---- 启动自检（只在带 --capture / --test-input 等参数时生效）----
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// 等渲染进程上报当前宠物的动作列表后再继续，超时抛错
async function waitForPetState(timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs && !petState.actions.length) await wait(80);
  if (!petState.actions.length) throw new Error('渲染进程未上报宠物动作');
}

// 当前宠物的单击动作列表，渲染进程未单独上报时退回非循环、非待机的菜单动作
function clickClipsOf() {
  if (petState.clickClips.length) return petState.clickClips;
  return petState.actions.filter(action => !action.loop && action.clip !== petState.idleClip).map(action => action.clip);
}

// 截取窗口画面，统计不透明像素占比，确认模型确实画出来了
async function saveShot(file) {
  const image = await win.webContents.capturePage();
  const bitmap = image.toBitmap();
  let opaque = 0;
  for (let i = 3; i < bitmap.length; i += 4) if (bitmap[i] > 16) opaque++;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, image.toPNG());
  const { width, height } = image.getSize();
  console.log(`[verify] 截图 ${file} ${width}x${height} 不透明占比 ${(opaque / (width * height) * 100).toFixed(1)}%`);
}

// 截取窗口画面里不透明像素的包围盒，用来自检原地动作没有发生位移
async function opaqueBox() {
  const image = await win.webContents.capturePage();
  const { width, height } = image.getSize();
  const bitmap = image.toBitmap();
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (bitmap[(y * width + x) * 4 + 3] > 16) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return { width: maxX - minX + 1, height: maxY - minY + 1, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
}

// 隔 intervalMs 截两帧，统计发生变化的像素数：大于 0 说明画面还在动
async function motionPixels(intervalMs) {
  const a = (await win.webContents.capturePage()).toBitmap();
  await wait(intervalMs);
  const b = (await win.webContents.capturePage()).toBitmap();
  let changed = 0;
  for (let i = 0; i + 3 < a.length; i += 4) {
    const diff = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]), Math.abs(a[i + 3] - b[i + 3]));
    if (diff > 12) changed++;
  }
  return changed;
}

// 用 PowerShell 驱动真实鼠标（注入式绝对移动、点击、相对移动），模拟用户实际操作
function createMouseDriver() {
  const scale = screen.getPrimaryDisplay().scaleFactor;
  const px = value => Math.round(value * scale);
  const physW = Math.round(screen.getPrimaryDisplay().size.width * scale);
  const physH = Math.round(screen.getPrimaryDisplay().size.height * scale);
  // 注入式绝对移动：和真实鼠标一样会产生 mousemove 输入（SetCursorPos 跳转不会触发主进程的转发）
  const absMove = (x, y) => `[PetInput]::mouse_event(0x8001, ${Math.round(x * 65535 / (physW - 1))}, ${Math.round(y * 65535 / (physH - 1))}, 0, [UIntPtr]::Zero)`;
  // 单击：按下 60ms 后松开，再等 300ms
  const click = [
    '[PetInput]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)', 'Start-Sleep -Milliseconds 60',
    '[PetInput]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)', 'Start-Sleep -Milliseconds 300',
  ];
  const relativeSteps = (dx, dy, count) => Array.from({ length: count }, () => [
    `[PetInput]::mouse_event(1, ${px(dx)}, ${px(dy)}, 0, [UIntPtr]::Zero)`, 'Start-Sleep -Milliseconds 45',
  ]).flat();
  return { px, absMove, click, relativeSteps };
}

// 用 PowerShell 驱动真实鼠标（SetCursorPos 定位、mouse_event 点击与相对移动），返回脚本输出；
// 异步执行，避免阻塞主进程处理 IPC
function runPowerShellMouse(lines) {
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type \'using System; using System.Runtime.InteropServices; public static class PetInput { [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y); [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra); }\'',
    ...lines,
  ];
  return new Promise((resolve, reject) => {
    require('node:child_process').execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', script.join('; ')], (error, stdout) => {
      if (error) { reject(error); return; }
      resolve(String(stdout));
    });
  });
}

// 页面就绪后的自检：截图 → 切换宠物 → 验证动作/菜单/鼠标交互
async function onPetReady() {
  if (flags.capture) {
    await wait(1500);
    await saveShot(flags.capture);
    app.quit();
    return;
  }
  if (flags['test-login']) {
    await wait(500);
    const item = buildPetMenu().items.find(entry => entry.label === '开机自启');
    const before = isLoginEnabled();
    // 菜单项的 click 会先翻转 checked 再调回调，连点两次等于开启再恢复原状态
    item.click(item);
    const toggled = isLoginEnabled();
    item.click(item);
    const restored = isLoginEnabled();
    console.log(`[verify] 开机自启菜单项：type=${item.type}，初始=${before}，切换后=${toggled}（预期 ${!before}），恢复后=${restored}（预期 ${before}）`);
    app.quit();
    return;
  }
  if (flags['test-switch']) {
    const target = String(flags['test-switch']);
    const startPet = currentPet;
    const pets = listPets();
    if (!pets.includes(target)) throw new Error(`找不到宠物目录 ${target}`);
    console.log(`[verify] 切换宠物测试：${startPet} → ${target} → ${startPet}，可用宠物：${pets.join('、')}`);
    switchTestRunning = true;
    const describe = (pet) => `idle=${pet.idleClip}，动作 ${pet.actions.length} 个（${pet.actions.map(action => action.label).join('、')}）`;
    console.log(`[verify] 初始宠物 ${startPet}：${describe(petState)}`);

    // 通过右键菜单「切换宠物」子菜单切到目标宠物，等页面重载并上报新宠物状态
    const menuTarget = buildPetMenu().items.find(entry => entry.label === '切换宠物').submenu.items.find(entry => entry.label === target);
    menuTarget.click(menuTarget);
    await waitForPetState(15000);
    console.log(`[verify] 切到 ${currentPet}：${describe(petState)}`);
    const menuAfter = buildPetMenu().items.find(entry => entry.label === '切换宠物');
    console.log(`[verify] 切换宠物菜单：${menuAfter.submenu.items.map(entry => entry.label + (entry.checked ? '✓' : '')).join(' / ')}`);

    // 再通过同一个子菜单切回原宠物，确认来回切换都正常
    const menuBack = menuAfter.submenu.items.find(entry => entry.label === startPet);
    menuBack.click(menuBack);
    await waitForPetState(15000);
    const switchedBack = currentPet === startPet;
    console.log(`[verify] 切回 ${currentPet}（预期 ${startPet}，${switchedBack ? '一致' : '不一致'}）：${describe(petState)}`);
    if (!switchedBack) throw new Error('切换宠物后未能切回原宠物');
    app.quit();
    return;
  }
  if (flags['test-clips']) {
    await wait(1500);
    const cx = Math.round(WIN_WIDTH / 2);
    const cy = Math.round(WIN_HEIGHT * 0.58);
    const clickClips = clickClipsOf();
    const total = Math.min(clickClips.length, 6);
    console.log(`[verify] 待机基线：450ms 内变化像素 ${await motionPixels(450)}（预期 >0）；单击动作 ${total} 个：${clickClips.slice(0, total).join('、')}`);
    for (let k = 0; k < total; k++) {
      rendererLogs = [];
      // 固定 Math.random 让第 k 次点击必选第 k 个单击动作
      await win.webContents.executeJavaScript(`Math.random = () => ${((k + 0.5) / total).toFixed(4)}; true`);
      win.webContents.sendInputEvent({ type: 'mouseDown', x: cx, y: cy, button: 'left', clickCount: 1 });
      win.webContents.sendInputEvent({ type: 'mouseUp', x: cx, y: cy, button: 'left', clickCount: 1 });
      const expected = clickClips[k];
      const t0 = Date.now();
      while (Date.now() - t0 < 6000 && !rendererLogs.some(line => line.includes(`动作 ${expected} 结束 → 回到 ${petState.idleClip}`))) await wait(100);
      const started = rendererLogs.find(line => line.startsWith('点击 →')) || `（未开始，预期 ${expected}）`;
      const ended = rendererLogs.find(line => line.includes(`动作 ${expected} 结束 → 回到 ${petState.idleClip}`)) || `（6 秒内未结束，预期 ${expected}）`;
      await wait(500); // 等 0.2 秒淡回待机结束后再测，确认待机动画在持续跑
      const motion = await motionPixels(450);
      console.log(`[verify] 动作 ${k + 1}/${total}：${started} | ${ended} | 淡回待机后 450ms 变化像素 ${motion}（预期 >0）`);
      await wait(300);
    }
    app.quit();
    return;
  }
  if (flags['test-menu']) {
    await wait(1500);
    const idleClip = petState.idleClip;
    const menu = buildPetMenu();
    const actionItems = menu.items.filter(item => item.type === 'normal' && item.label !== '退出桌宠');
    console.log(`[verify] 右键菜单动作项 ${actionItems.length} 个：${actionItems.map(item => item.label).join('、')}`);
    const infoOf = label => petState.actions.find(action => action.label === label);
    const itemOfClip = clip => menu.items.find(item => item.type === 'normal' && infoOf(item.label)?.clip === clip);
    // 逐项触发菜单点击：循环动作验证原地循环不结束，待机验证立刻回到待机，其余一次性动作验证播完淡回待机
    for (const item of actionItems) {
      const info = infoOf(item.label);
      if (!info) { console.log(`[verify] 菜单「${item.label}」：未在宠物动作列表中找到对应动作`); continue; }
      rendererLogs = [];
      item.click();
      const started = Date.now();
      while (Date.now() - started < 3000 && !rendererLogs.some(line => line.startsWith('菜单 →'))) await wait(100);
      if (info.clip === idleClip) {
        const startedLine = rendererLogs.find(line => line.startsWith('菜单 →')) || '（未触发）';
        console.log(`[verify] 菜单「${item.label}」：${startedLine}`);
        continue;
      }
      if (info.loop) {
        await wait(300);
        const boxA = await opaqueBox();
        await wait(Math.round(info.duration * 2000)); // 隔两个循环周期比包围盒，验证原地循环没有位移
        const boxB = await opaqueBox();
        const drift = Math.hypot(boxB.cx - boxA.cx, boxB.cy - boxA.cy);
        const resized = Math.max(Math.abs(boxB.width - boxA.width), Math.abs(boxB.height - boxA.height));
        const startedLine = rendererLogs.find(line => line.startsWith('菜单 →')) || '（未触发）';
        const stillLooping = !rendererLogs.some(line => line.includes(`→ 回到 ${idleClip}`));
        console.log(`[verify] 菜单「${item.label}」：${startedLine} | 持续循环=${stillLooping} | 两周期后中心偏移 ${drift.toFixed(1)}px、包围盒尺寸差 ${resized}px（${boxA.width}x${boxA.height} → ${boxB.width}x${boxB.height}）`);
        continue;
      }
      const endedMarker = `动作 ${info.clip} 结束 → 回到 ${idleClip}`;
      const timeout = info.duration * 1000 + 4000;
      while (Date.now() - started < timeout && !rendererLogs.some(line => line.includes(endedMarker))) await wait(100);
      const startedLine = rendererLogs.find(line => line.startsWith('菜单 →')) || '（未触发）';
      const endedLine = rendererLogs.find(line => line.includes(endedMarker)) || `（${timeout.toFixed(0)}ms 内未结束）`;
      console.log(`[verify] 菜单「${item.label}」：${startedLine} | ${endedLine}`);
      await wait(300);
    }
    // 打断测试：选最长的非循环动作播到一半改选一个短动作，应直接切到新动作并正常结束
    const oneShot = petState.actions.filter(action => !action.loop && action.clip !== idleClip);
    const longAction = oneShot.reduce((best, action) => (!best || action.duration > best.duration ? action : best), null);
    const shortAction = oneShot.find(action => action !== longAction) || longAction;
    if (longAction && shortAction && longAction !== shortAction) {
      rendererLogs = [];
      itemOfClip(longAction.clip)?.click();
      await wait(500);
      itemOfClip(shortAction.clip)?.click();
      const marker = `动作 ${shortAction.clip} 结束 → 回到 ${idleClip}`;
      const t1 = Date.now();
      while (Date.now() - t1 < shortAction.duration * 1000 + 4000 && !rendererLogs.some(line => line.includes(marker))) await wait(100);
      console.log(`[verify] 菜单打断（${longAction.clip} → ${shortAction.clip}）：${rendererLogs.filter(line => line.startsWith('菜单 →') || line.includes('结束 →')).join(' | ')}`);
    }
    // 循环动作中选「待机」应停下淡回待机
    const walkInfo = petState.actions.find(action => action.loop && action.clip === 'World_Walk') || petState.actions.find(action => action.loop);
    if (walkInfo) {
      rendererLogs = [];
      itemOfClip(walkInfo.clip)?.click();
      await wait(600);
      itemOfClip(idleClip)?.click();
      const t2 = Date.now();
      while (Date.now() - t2 < 3000 && !rendererLogs.some(line => line.includes(`菜单 → 回到 ${idleClip}`))) await wait(100);
      console.log(`[verify] ${walkInfo.label}选待机停下：${rendererLogs.filter(line => line.startsWith('菜单 →')).join(' | ')}`);
    }
    // 循环动作中单击：应打断循环、播随机动作并正常结束
    const runInfo = petState.actions.find(action => action.loop && action.clip === 'World_Run') || petState.actions.find(action => action.loop && action !== walkInfo);
    const firstClick = clickClipsOf();
    if (runInfo && firstClick) {
      rendererLogs = [];
      itemOfClip(runInfo.clip)?.click();
      await wait(600);
      // 固定 Math.random 让单击必选第 1 个动作
      await win.webContents.executeJavaScript(`Math.random = () => ${(0.5 / firstClick.length).toFixed(4)}; true`);
      const cx = Math.round(WIN_WIDTH / 2);
      const cy = Math.round(WIN_HEIGHT * 0.58);
      win.webContents.sendInputEvent({ type: 'mouseDown', x: cx, y: cy, button: 'left', clickCount: 1 });
      win.webContents.sendInputEvent({ type: 'mouseUp', x: cx, y: cy, button: 'left', clickCount: 1 });
      const marker = `动作 ${firstClick[0]} 结束 → 回到 ${idleClip}`;
      const t3 = Date.now();
      while (Date.now() - t3 < 6000 && !rendererLogs.some(line => line.includes(marker))) await wait(100);
      console.log(`[verify] ${runInfo.label}中单击：${rendererLogs.filter(line => line.startsWith('菜单 →') || line.startsWith('点击 →') || line.includes('结束 →')).join(' | ')}`);
    }
    app.quit();
    return;
  }
  if (flags['test-reclick']) {
    const dir = path.resolve(flags['test-reclick']);
    const { px, absMove, click, relativeSteps } = createMouseDriver();
    const cursorBackup = screen.getCursorScreenPoint();
    await wait(1500);
    const cx = Math.round(WIN_WIDTH / 2);
    const cy = Math.round(WIN_HEIGHT * 0.58);
    const [x0, y0] = win.getPosition();
    const cornerX = x0 + 14, cornerY = y0 + 14;
    const centerX = x0 + cx, centerY = y0 + cy;
    const sweepToPet = [
      absMove(cornerX, cornerY), 'Start-Sleep -Milliseconds 250',
      ...relativeSteps(9, 5, 9),
      absMove(centerX, centerY), 'Start-Sleep -Milliseconds 350',
    ];
    // 1) 真实点击一次，光标原地不动，连续观察 4 秒内画面是否一直在动
    rendererLogs = [];
    await runPowerShellMouse([...sweepToPet, ...click]);
    console.log(`[verify] 第一次点击：点击 ${countLogs('点击 →')} 次（预期 1），穿透状态=${ignoringMouse}`);
    for (let step = 1; step <= 8; step++) {
      const motion = await motionPixels(500);
      console.log(`[verify] 点击后 ${(step * 0.5).toFixed(1)}s：500ms 内画面变化像素 ${motion}（预期 >0），穿透状态=${ignoringMouse}`);
    }
    await saveShot(path.join(dir, 'after-click.png'));
    // 2) 光标不挪，原地再点一次
    rendererLogs = [];
    await runPowerShellMouse([...click]);
    console.log(`[verify] 原地再点（不挪鼠标）：点击 ${countLogs('点击 →')} 次（预期 1），穿透状态=${ignoringMouse}`);
    await wait(2200);
    // 3) 轻挪 3px 后点一次
    rendererLogs = [];
    await runPowerShellMouse([...relativeSteps(1, 0, 3), 'Start-Sleep -Milliseconds 250', ...click]);
    console.log(`[verify] 轻挪 3px 后点击：点击 ${countLogs('点击 →')} 次（预期 1），穿透状态=${ignoringMouse}`);
    await wait(2200);
    await runPowerShellMouse([`[PetInput]::SetCursorPos(${px(cursorBackup.x)}, ${px(cursorBackup.y)}) | Out-Null`]);
    app.quit();
    return;
  }
  if (flags['test-input']) {
    const dir = path.resolve(flags['test-input']);
    const { px, absMove, click, relativeSteps } = createMouseDriver();
    const cursorBackup = screen.getCursorScreenPoint();

    await wait(1500);
    await saveShot(path.join(dir, '1-idle.png'));
    const cx = Math.round(WIN_WIDTH / 2);
    const cy = Math.round(WIN_HEIGHT * 0.58);
    const [x0, y0] = win.getPosition();
    const cornerX = x0 + 14, cornerY = y0 + 14;
    const centerX = x0 + cx, centerY = y0 + cy;
    // 从透明角落分步划向窗口中心：穿透期间靠主进程转发的 mousemove 让渲染进程重新采样
    const sweepToPet = [
      absMove(cornerX, cornerY), 'Start-Sleep -Milliseconds 250',
      ...relativeSteps(9, 5, 9),
      absMove(centerX, centerY), 'Start-Sleep -Milliseconds 350',
    ];

    // 1) 透明角落真实点击：应穿透到桌面，桌宠收不到点击
    rendererLogs = [];
    await runPowerShellMouse([
      absMove(cornerX, cornerY), 'Start-Sleep -Milliseconds 300',
      ...click,
    ]);
    console.log(`[verify] 透明角落点击：桌宠收到 ${countLogs('点击 →')} 次（预期 0）`);

    // 2) 真实光标划到角色身上：应切回可交互，真实点击应触发动作 + 语音/音效
    rendererLogs = [];
    await runPowerShellMouse([...sweepToPet, ...click]);
    await wait(200);
    console.log(`[verify] 角色上真实点击：点击 ${countLogs('点击 →')} 次（预期 1），声音 ${countLogs('声音 →')} 条（预期 2），切回交互 ${countLogs('光标压在角色上')} 次（预期 ≥1）`);
    await saveShot(path.join(dir, '2-click.png'));
    await wait(1700);

    // 3) 光标先轻挪回角色上（应恢复可交互），再移到透明角落点击（应重新穿透）
    rendererLogs = [];
    await runPowerShellMouse([
      ...relativeSteps(1, 0, 3), 'Start-Sleep -Milliseconds 300',
      absMove(cornerX, cornerY), 'Start-Sleep -Milliseconds 400',
      ...click,
    ]);
    console.log(`[verify] 移回透明角落后点击：桌宠收到 ${countLogs('点击 →')} 次（预期 0），恢复穿透 ${countLogs('光标离开角色')} 次（预期 ≥1）`);

    // 4) 真实鼠标拖拽：窗口位移应等于光标位移
    await runPowerShellMouse(sweepToPet);
    const [bx, by] = win.getPosition();
    const dragOut = await runPowerShellMouse([
      '[PetInput]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)', 'Start-Sleep -Milliseconds 80',
      ...relativeSteps(20, 7, 6),
      '[PetInput]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)', 'Start-Sleep -Milliseconds 200',
      '$end = [System.Windows.Forms.Cursor]::Position',
      'Write-Output "$($end.X),$($end.Y)"',
    ]);
    const [endX, endY] = dragOut.trim().split(',').map(Number);
    const [ax, ay] = win.getPosition();
    console.log(`[verify] 真实鼠标拖拽：光标 (${px(centerX)}, ${px(centerY)}) → (${endX}, ${endY})，窗口 (${bx}, ${by}) → (${ax}, ${ay})，位移 (${ax - bx}, ${ay - by})`);
    await saveShot(path.join(dir, '3-drag.png'));

    // 5) 右键：应弹出退出菜单（合成事件不依赖光标位置）
    win.webContents.sendInputEvent({ type: 'mouseDown', x: cx, y: cy, button: 'right', clickCount: 1 });
    win.webContents.sendInputEvent({ type: 'mouseUp', x: cx, y: cy, button: 'right', clickCount: 1 });
    await wait(600);
    // 把用户光标放回测试前的位置
    await runPowerShellMouse([`[PetInput]::SetCursorPos(${px(cursorBackup.x)}, ${px(cursorBackup.y)}) | Out-Null`]);
    app.quit();
  }
}

app.whenReady().then(() => {
  registerPetProtocol();
  registerIpc();
  createWindow();
});

app.on('window-all-closed', () => app.quit());

// 退出时从多开注册表移除本实例
app.on('will-quit', () => {
  if (!isVerifyRun()) writeInstances(null);
});
