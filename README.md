# Big-Eared Hoodie（大耳帽兜）桌面宠物

基于 Electron + Three.js 的 Windows 透明置顶桌面宠物：把《洛克王国》里的大耳帽兜、帽兜娃娃、雪影娃娃、菊花梨（均为异色款）养在桌面上——可拖拽、可点击互动、可右键点播动作、可随时切换宠物，透明区域鼠标直接穿透，不挡桌面操作。

![大耳帽兜预览](docs/preview.png)

## 功能特性

- 透明无边框置顶窗口，落在透明区域的鼠标事件直接穿透，只有角色身上才能点到
- 多宠物：内置「大耳帽兜」（默认）、「帽兜娃娃」、「雪影娃娃」与「菊花梨」，右键菜单「切换宠物」随时来回切，选择会被记住，下次启动自动恢复
- 换宠物只改素材目录：把宠物素材放进 `pets/<目录名>/` 就会自动出现在切换菜单，动作菜单、表情与语音都按该目录的 `pet.json` 自动生成
- 左键拖拽移动，单击随机播放动作并带语音/音效
- 右键菜单动作项按宠物自动生成（大耳帽兜/帽兜娃娃/雪影娃娃 13 个：待机、走路、奔跑、警觉、生气、害怕、开心、放松、难过、受惊、展示、站立睡眠、眩晕；菊花梨另有入睡、睡眠中（循环）、醒来，共 16 个；另含「切换宠物」「开机自启」与「退出桌宠」）；走路/奔跑为原地循环，单击即可打断
- 记住上次拖拽的位置，下次启动回到原位；位置跑出屏幕范围时自动回到默认右下角
- 多实例：没有单实例锁，想养几只就再启动几次，新角色会自动错开不叠在一起
- 右键可勾选开机自启（打包版指向当前 exe，移动文件夹后重新勾选一次即可）

## 快速开始

环境：Windows 10/11 x64，Node.js 22（实测版本）。

```bash
cd desktop-pet
npm install          # 国内网络可加 --registry=https://registry.npmmirror.com
npm start            # 启动桌宠
```

也可以直接双击 `desktop-pet/启动桌宠.bat`（不依赖 node 在 PATH 中，直接使用 `node_modules` 里安装好的 Electron）。

### 打包免安装版

```bash
cd desktop-pet
npm run dist
```

产物：
- 免安装文件夹：`desktop-pet/dist/win-unpacked/Big-Eared Hoodie.exe`，整个文件夹拷走即可运行（约 450 MB，体积大头是 Electron 运行时，四只宠物素材合计约 71 MB）
- 绿色压缩包：`desktop-pet/dist/Big-Eared Hoodie-0.1.0-win.zip`（约 198 MB，解压后运行 exe）

exe 内嵌 `build/icon.png` 的帽兜应用图标。

## 操作说明

| 操作 | 效果 |
| --- | --- |
| 左键拖拽角色 | 移动窗口到任意位置 |
| 左键单击角色 | 随机播放一个动作（含语音/音效） |
| 右键角色 → 动作 | 点播任意动作、循环走路/奔跑、回到待机 |
| 右键角色 → 切换宠物 | 在大耳帽兜、帽兜娃娃、雪影娃娃与菊花梨之间切换，选择会被记住 |
| 右键角色 → 开机自启 | 开关登录后自动启动 |
| 左键单击走路/奔跑中的角色 | 打断循环，随机播放一个动作 |
| 拖拽后退出 | 下次启动回到上次拖拽的位置 |

## 切换宠物与添加新宠物

- 切换：右键角色 →「切换宠物」→ 选择目标宠物即可在当前窗口原地切换；上次选择保存在 `%APPDATA%\big-eared-hoodie\settings.json`，下次启动自动恢复，默认是「大耳帽兜」
- 临时指定：启动参数 `--pet=帽兜娃娃` 可在本次启动直接指定宠物（不修改已保存的选择）
- 添加新宠物：把素材放成 `pets/<宠物名>/` 目录（里面至少有 `pet.json`），重新打开右键菜单即可看到新宠物，无需改代码。可以用脚本下载：
  ```bash
  node fetch-roco-pet.mjs 帽兜娃娃 --out "pets/帽兜娃娃"
  ```
- 素材约定：沿用查看器导出的目录结构（`pet.json`、`model.glb`、`tex/`、`audio/`）。渲染进程按 `pet.json` 的材质槽重建材质并自动优先使用 `shiny` 异色贴图；右键动作按 `pet.json` 的「待机、情绪与睡眠」分组生成（动作名约定 `World_Idle` / `World_Walk` / `World_Run` 与 `Common_*`，分组里以 `_Loop` 结尾的片段会自动循环播放），模型里缺少的某个动作会自动跳过

## 目录结构

```
├─ desktop-pet/           Electron 应用
│  ├─ main.js             主进程：透明置顶窗口、pet:// 协议、多宠物发现与切换、右键菜单、拖拽与鼠标穿透 IPC、位置记忆/多开错开/开机自启、自检驱动
│  ├─ preload.js          预加载脚本：向页面暴露 petBridge IPC 接口
│  ├─ renderer.js         渲染进程：按宠物目录加载素材、Three.js 角色渲染、材质重建、表情切换、动画状态机、语音音效
│  ├─ index.html          页面入口
│  ├─ build/icon.png      应用图标（打包时嵌入 exe）
│  └─ 启动桌宠.bat         免命令行双击启动
├─ pets/                  宠物素材目录（每只宠物一个子目录，新目录自动出现在切换菜单）
│  ├─ 大耳帽兜/            默认宠物：model.glb、贴图 tex/、动作与语音配置 pet.json、音频 audio/（含异色贴图）
│  ├─ 帽兜娃娃/            另一只内置宠物：结构同上（含异色贴图）
│  ├─ 雪影娃娃/            另一只内置宠物：结构同上（含异色贴图）
│  └─ 菊花梨/              另一只内置宠物：结构同上（含异色贴图）
├─ docs/preview.png       README 预览图
├─ fetch-roco-pet.mjs     从 rocom.vip 宠物查看器解包下载素材的脚本
└─ README.md
```

## 自检命令

主进程内置了一套启动自检，给 Electron 传对应参数即可（输出写到 `verify/`，运行时自动创建、不提交；配合 `--log=verify/run.log` 把日志写入文件，Windows 下 GUI 进程 stdout 不可靠）。任意自检都可以加 `--pet=<宠物目录名>` 指定要测的宠物：

```bash
cd desktop-pet
npx electron . --capture=verify/1-idle.png                    # 截取窗口画面，统计不透明像素占比
npx electron . --pet=帽兜娃娃 --capture=verify/wawa.png       # 用帽兜娃娃截图
npx electron . --test-switch=帽兜娃娃                         # 通过右键菜单来回切换两只宠物并核对动作菜单
npx electron . --test-clips                                   # 连续点击 6 次，验证动作、语音与淡回待机
npx electron . --test-menu                                    # 遍历右键菜单全部动作，验证原地循环不位移
npx electron . --test-reclick=verify/reclick                  # 连续点击验证动作打断与淡回待机
npx electron . --test-input=verify                            # 真实鼠标验证透明区域穿透、角色点击与拖拽
npx electron . --test-login                                   # 菜单「开机自启」开关切换并恢复原状态
```

## 技术栈

- Electron 45（无边框透明置顶窗口、`setIgnoreMouseEvents` 像素级穿透、自定义 `pet://` 协议）
- Three.js 0.188（GLB 模型加载、贴图 sRGB 校准、AnimationMixer 动画状态机）
- `<audio>` 语音音效
- electron-builder（Windows 免安装文件夹版与 zip 绿色包）

## 素材说明

角色模型、动作与音频素材来自 rocom.vip 宠物查看器解包，版权归原游戏及官方所有，本项目仅供学习与交流使用。
