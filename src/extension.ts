/*
 * Copyright (C) 2026 阴阳灰仔 (GrayCub)
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import Winreg from "winreg";

const NODE_TREE_VIEW_ID = "ministudiohelper.ministudionodetree";
const MINISTUDIO_PROCESS_NAME = "miniworldstudio.exe";
const DOM_DUMP_DEBOUNCE_MS = 50;
const DOM_DUMP_READ_RETRIES = 3;
const EMPTY_DOM_NODE: DomNode = { children: [] };
const SCRIPT_NODE_CLASSES = new Set(["Script", "ModuleScript", "LocalScript"]);
const NODE_ICON_CACHE = new Map<string, vscode.ThemeIcon | vscode.Uri>();
const NODE_TREE_EXPORT_CACHE = new Map<string, string>();
const ROOT_NODE_ORDER = [
  "WorkSpace",
  "Players",
  "MainStorage",
  "ServerStorage",
  "ServerScriptService",
  "StarterGui",
  "StarterPack",
  "StartPlayer",
  "VoiceChatService",
  "GameSetting",
  "MaterialService",
  "Teams",
  "LocalFirst",
  "Localization",
  "InitStorage",
  "CustomConfigService",
  "PluginsService",
] as const;

export interface MiniWorldPaths {
  installPath: string;
  mapPath: string;
  projectPath: string;
}

interface RegistryKey {
  key: string;
  values(
    callback: (error: Error | null, values?: RegistryValue[]) => void,
  ): void;
}

interface RegistryValue {
  name: string;
  value: string;
}

interface DomNode {
  id?: string | number;
  name?: string;
  className?: string;
  children?: DomNode[];
}

interface DomMap {
  root?: DomNode;
}

interface DomDump {
  activeMapId?: string | number;
  maps?: Record<string, DomMap>;
}

interface ProjectFile {
  projectName?: string;
  mapOwid?: string | number;
}

interface ScriptOpenContext {
  node: DomNode;
  scriptParentPath: string;
}

class MiniStudioTreeItem extends vscode.TreeItem {
  public constructor(
    public readonly node: DomNode,
    extensionPath: string,
    public readonly scriptParentPath: string,
  ) {
    const children = Array.isArray(node.children) ? node.children : [];
    super(
      node.name || node.className || "SandboxNode",
      children.length > 0
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );

    this.description = node.className || "SandboxNode";
    this.tooltip = this.description;
    this.iconPath = MiniStudioTreeItem.iconFor(node.className, extensionPath);
    this.contextValue = "ministudioNode";
    this.id =
      typeof node.id === "string" || typeof node.id === "number"
        ? `ministudio-node-${node.id}`
        : undefined;
    if (isScriptNode(node)) {
      this.command = {
        command: "ministudiohelper.openScript",
        title: "打开脚本",
        arguments: [{ node, scriptParentPath } as ScriptOpenContext],
      };
    }
  }

  private static iconFor(
    className: string | undefined,
    extensionPath: string,
  ): vscode.ThemeIcon | vscode.Uri {
    const cacheKey = `${extensionPath}:${className || "SandboxNode"}`;
    const cachedIcon = NODE_ICON_CACHE.get(cacheKey);
    if (cachedIcon) {
      return cachedIcon;
    }

    const imagesPath = path.join(extensionPath, "images");
    const requestedIcon = path.join(
      imagesPath,
      `${className || "SandboxNode"}.png`,
    );
    if (fs.existsSync(requestedIcon)) {
      const icon = vscode.Uri.file(requestedIcon);
      NODE_ICON_CACHE.set(cacheKey, icon);
      return icon;
    }
    const fallbackIcon = path.join(imagesPath, "SandboxNode.png");
    if (fs.existsSync(fallbackIcon)) {
      const icon = vscode.Uri.file(fallbackIcon);
      NODE_ICON_CACHE.set(cacheKey, icon);
      return icon;
    }
    const icon = new vscode.ThemeIcon("symbol-object");
    NODE_ICON_CACHE.set(cacheKey, icon);
    return icon;
  }
}

class MiniStudioNodeTreeProvider implements vscode.TreeDataProvider<MiniStudioTreeItem> {
  private readonly changeEmitter = new vscode.EventEmitter<
    MiniStudioTreeItem | undefined | void
  >();
  public readonly onDidChangeTreeData = this.changeEmitter.event;

  public constructor(
    private root: DomNode,
    private readonly extensionPath: string,
    private readonly scriptRootPath: string,
  ) {}

  public getTreeItem(element: MiniStudioTreeItem): vscode.TreeItem {
    return element;
  }

  public getChildren(
    element?: MiniStudioTreeItem,
  ): vscode.ProviderResult<MiniStudioTreeItem[]> {
    const parent = element ? element.node : this.root;
    const children = element
      ? getChildren(parent)
      : getVisibleRootNodes(parent);
    const scriptParentPath = element
      ? getChildScriptDirectory(element)
      : this.scriptRootPath;
    return children.map(
      (node) =>
        new MiniStudioTreeItem(node, this.extensionPath, scriptParentPath),
    );
  }

  public updateRoot(root: DomNode): void {
    this.root = root;
    this.changeEmitter.fire();
  }

  public dispose(): void {
    this.changeEmitter.dispose();
  }
}

interface ValidatedEnvironment {
  activeMapId: string;
  projectName: string;
  dump: DomDump;
  dumpPath: string;
  workspaceRootPath: string;
}

export async function activate(
  context: vscode.ExtensionContext,
): Promise<void> {
  // 检查环境：检测到 MiniStudio 之前不做任何写入
  const environment = await validateEnvironment();
  if (!environment) {
    return;
  }

  // 确保NodeTree补全文件存在（工作区文件，不是配置）
  const workspaceRootPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (workspaceRootPath) {
    ensureWorkspaceNodeTreeDts(workspaceRootPath);
  }

  // 检测到 MiniStudio 后才配置 LuaLS；只写工作区配置
  try {
    await setupLuaLs(context.extensionPath);
  } catch (e) {
    console.warn("[MinistudioHelper] Lua language-server config failed:", e);
  }
  // 折叠资源管理器展开的文件夹
  collapseExplorerFolders();

  // 注册命令
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ministudiohelper.copyNodeName",
      (item?: MiniStudioTreeItem) => copyTreeItemValue(item, "name"),
    ),
    vscode.commands.registerCommand(
      "ministudiohelper.copyTypeName",
      (item?: MiniStudioTreeItem) => copyTreeItemValue(item, "className"),
    ),
    vscode.commands.registerCommand(
      "ministudiohelper.openScript",
      (arg?: ScriptOpenContext) => openScript(arg),
    ),
  );

  try {
    // 创建节点树提供者
    const activeMap = environment.dump.maps?.[environment.activeMapId];
    const provider = new MiniStudioNodeTreeProvider(
      activeMap?.root || EMPTY_DOM_NODE,
      context.extensionPath,
      path.join(environment.workspaceRootPath, "data", "scriptFiles", "game"),
    );
    // 创建侧边栏视图，并设置标题
    const treeView = vscode.window.createTreeView(NODE_TREE_VIEW_ID, {
      treeDataProvider: provider,
      showCollapseAll: true,
    });
    treeView.title = environment.projectName;
    // 把当前地图的节点树结构转换为 Lua 智能提示类型文件
    try {
      exportNodeTree(
        workspaceNodeTreePath(environment.workspaceRootPath),
        activeMap?.root || EMPTY_DOM_NODE,
      );
    } catch {
      // non-critical
    }

    // 启动文件监视器
    const dumpWatcher = new DomDumpWatcher(
      environment.dumpPath,
      provider,
      treeView,
      workspaceNodeTreePath(environment.workspaceRootPath),
    );
    dumpWatcher.start();
    // 将数据提供者、文件监视器、树视图放入context.subscriptions
    // 插件禁用或结束时，清理context.subscriptions中的对象
    context.subscriptions.push(provider, treeView, dumpWatcher);
  } catch (e) {
    void vscode.window.showErrorMessage(
      `[MinistudioHelper] 节点树初始化失败: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

// 导出节点树
function exportNodeTree(dtsPath: string, rootNode: DomNode): boolean {
  const formattedTree = { game: formatDomNode(rootNode) };
  const json = JSON.stringify(formattedTree, null, 2);
  const embeddedTreeJson = JSON.stringify(formattedTree);
  const previous = NODE_TREE_EXPORT_CACHE.get(dtsPath);
  if (previous === json) {
    return false;
  }

  const dts = generateNodeTreeDts(
    rootNode,
    embeddedTreeJson,
    Date.now().toString(),
  );
  writeNodeTreeDts(dtsPath, undefined, dts);
  NODE_TREE_EXPORT_CACHE.set(dtsPath, json);
  return true;
}

function isLuaIdentifier(name: string): boolean {
  return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name);
}

function sanitizeClassSegment(name: string): string {
  return name.replace(/[^a-zA-Z0-9_]/g, "_");
}

function withRuntimeVirtualNodes(root: DomNode): DomNode {
  const children = Array.isArray(root.children) ? root.children : [];
  const byName = new Map<string, DomNode>();
  for (const child of children) {
    if (child.name && !byName.has(child.name)) byName.set(child.name, child);
  }

  const players = byName.get("Players");
  const playerChildren = players && Array.isArray(players.children)
    ? players.children : [];
  if (playerChildren.some((c) => c.name === "LocalPlayer")) return root;

  const starterGui = byName.get("StarterGui");
  const guiChildren = starterGui && Array.isArray(starterGui.children)
    ? starterGui.children : [];

  const virtualPlayers: DomNode = {
    name: "Players",
    className: "Players",
    ...(players ?? {}),
    children: [
      ...playerChildren,
      {
        name: "LocalPlayer",
        className: "Player",
        children: [{
          name: "PlayerGui",
          className: "PlayerGui",
          children: guiChildren,
        }],
      },
    ],
  };

  if (!players) return { ...root, children: [...children, virtualPlayers] };
  return {
    ...root,
    children: children.map((c) => (c === players ? virtualPlayers : c)),
  };
}

// 生成LuaLS.d.lua文件，使`game.WorkSpace.MyModel`等获得语法提示
// 这是整个插件的核心
function generateNodeTreeDts(
  rootNode: DomNode,
  treeJson?: string,
  treeVersion?: string,
): string {
  const classDefs: string[] = [];

  function walk(node: DomNode, path: string[]): string {
    const children = Array.isArray(node.children)
      ? node.children.filter((c) => c.name)
      : [];
    const baseType = node.className || "SandboxNode";

    const className = `__MS_${path.map(sanitizeClassSegment).join("_")}`;
    const fields: string[] = [];

    // 添加动态索引签名，允许访问任意未显式声明的子节点或属性（消除黄色警报）
    fields.push(`---@field [string] any`);

    const childTypes: Array<{ name: string; type: string }> = [];

    for (const child of children) {
      if (!child.name || !isLuaIdentifier(child.name)) {
        continue;
      }
      const childType = walk(child, [...path, child.name]);
      fields.push(`---@field ${child.name} ${childType}`);
      childTypes.push({ name: child.name, type: childType });
    }

    // LuaLS 只有在「参数类型本身」里看到字符串字面量时，才会在引号内
    // （GetService("|") / WaitForChild('|')）给出候选。仅靠多个 ---@field
    // 精准重载，只会在引号前弹 EnumMember，引号内反而一个候选都没有。
    // 所以兜底签名用「所有子节点名字面量联合 | string」：
    //   - 字面量联合 -> 引号内有候选
    //   - |string    -> 传任意节点名不会被判类型不匹配
    // 精准重载仍然保留，按名字返回 __MS_ 类型的能力不受影响。
    const literalNames = childTypes.map((child) => JSON.stringify(child.name));
    const nameUnion = literalNames.length > 0
      ? `${literalNames.join("|")}|string`
      : "string";

    // 为具体的子节点生成精准返回类型的重载方法
    for (const child of childTypes) {
      const name = JSON.stringify(child.name);
      fields.push(
        `---@field FindFirstChild fun(self: ${className}, name: ${name}): ${child.type}`,
      );
      fields.push(
        `---@field WaitForChild fun(self: ${className}, name: ${name}): ${child.type}`,
      );

      const isServiceNode = path.length === 1;
      if (isServiceNode) {
        fields.push(
          `---@field GetService fun(self: ${className}, name: ${name}): ${child.type}`,
        );
      }
    }

    // 添加通用的兜底方法签名（参数带字面量联合，供引号内补全使用）
    fields.push(
      `---@field FindFirstChild fun(self: ${className}, name: ${nameUnion}): SandboxNode`,
    );
    fields.push(
      `---@field WaitForChild fun(self: ${className}, name: ${nameUnion}): SandboxNode`,
    );
    fields.push(
      `---@field GetChildren fun(self: ${className}): SandboxNode[]`,
    );
    if (path.length === 1) {
      fields.push(
        `---@field GetService fun(self: ${className}, name: ${nameUnion}): SandboxNode`,
      );
    }

    classDefs.push(`---@class ${className} : ${baseType}`);
    classDefs.push(...fields);
    classDefs.push("");

    return className;
  }

  const rootType = walk(withRuntimeVirtualNodes(rootNode), ["game"]);

  return [
    "---@meta",
    treeVersion ? `-- __MS_NODE_TREE_VERSION__ ${treeVersion}` : "",
    treeJson ? `-- __MS_NODE_TREE_JSON__ ${treeJson}` : "",
    "",
    ...classDefs,
    `---@type ${rootType}`,
    "game = {}",
    "",
  ].join("\n");
}

// 同步写入工作区提示文件(节点树文件)
// content没有的话则自动生成
function writeNodeTreeDts(
  dtsPath: string,
  rootNode?: DomNode,
  content?: string,
): void {
  fs.mkdirSync(path.dirname(dtsPath), { recursive: true });
  const dtsContent =
    content ||
    (rootNode
      ? generateNodeTreeDts(rootNode)
      : "---@meta\n---@type GameNode\ngame = {}\n");
  fs.writeFileSync(dtsPath, dtsContent, "utf8");
}

// 确保工作区提示文件(节点树文件)存在
function ensureWorkspaceNodeTreeDts(workspaceRootPath: string): void {
  const dtsPath = workspaceNodeTreePath(workspaceRootPath);
  if (fs.existsSync(dtsPath)) {
    return;
  }
  const baseDts = "---@meta\n---@type GameNode\ngame = {}\n";
  writeNodeTreeDts(dtsPath, undefined, baseDts);
}

// 获取工作区提示文件(节点树文件)->目录
function workspaceNodeTreeDirectory(workspaceRootPath: string): string {
  return path.join(workspaceRootPath, ".ministudio");
}

// 获取工作区提示文件(节点树文件)->路径
function workspaceNodeTreePath(workspaceRootPath: string): string {
  return path.join(workspaceNodeTreeDirectory(workspaceRootPath), "node_tree.d.lua");
}

function isManagedSdkPath(value: string): boolean {
  const normalized = path.normalize(value).toLowerCase();
  return normalized.endsWith(path.join("luals-addon", "sdk_types").toLowerCase());
}

function managedLibraryPaths(
  current: string[],
  sdkPath: string,
  generatedLibraryPath: string | undefined,
): string[] {
  const result = current.filter((entry) => !isManagedSdkPath(entry));
  result.push(sdkPath);
  if (generatedLibraryPath && !result.includes(generatedLibraryPath)) {
    result.push(generatedLibraryPath);
  }
  return result;
}

function sameStringArray(left: string[], right: string[]): boolean {
  return left.length === right.length
    && left.every((value, index) => value === right[index]);
}

// 用户是否在全局设置里手动配置过该键。
// 全局配置只由用户手动维护：插件不写全局，且全局有值时跳过工作区写入，
// 保证用户手写的全局配置始终生效、不会被复制到工作区配置里。
function hasGlobalValue(
  config: vscode.WorkspaceConfiguration,
  section: string,
): boolean {
  return config.inspect(section)?.globalValue !== undefined;
}

// 配置LuaLS：只写当前工作区的 .vscode/settings.json
async function setupLuaLs(extensionPath: string) {
  // 获取各种各样的路径
  const addonPath = path.join(extensionPath, "luals-addon");
  const sdkPath = path.join(addonPath, "sdk_types");
  const workspaceRootPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const generatedLibraryPath = workspaceRootPath
    ? workspaceNodeTreeDirectory(workspaceRootPath)
    : undefined;
  const pluginPath = path.join(addonPath, "plugin.lua");

  // 只写工作区配置（<工作区>/.vscode/settings.json）。
  // 全局配置一律不写，只由用户手动维护；全局手写的配置依然会被 LuaLS 读取生效。
  const workspaceFolders = vscode.workspace.workspaceFolders;
  if (!workspaceFolders || workspaceFolders.length === 0) {
    return;
  }
  const targetScope = vscode.ConfigurationTarget.Workspace;

  try {
    // 获取lua插件配置对象
    const luaConfig = vscode.workspace.getConfiguration("Lua");
    // 获取当前运行插件路径
    const currentPlugin = luaConfig.get<string>("runtime.plugin");
    // 如果当前运行插件跟脚本插件路径不同，则更新路径
    if (
      !hasGlobalValue(luaConfig, "runtime.plugin") &&
      currentPlugin !== pluginPath
    ) {
      await luaConfig.update("runtime.plugin", pluginPath, targetScope);
    }
    // 检查并确保插件自带的扩展目录（addonPath）已经被加入到 Lua 语言服务的第三方库白名单（workspace.userThirdParty）中
    // 如果没有，就自动把它添加进去
    const userThirdParty: string[] =
      luaConfig.get<string[]>("workspace.userThirdParty") || [];
    if (
      !hasGlobalValue(luaConfig, "workspace.userThirdParty") &&
      !userThirdParty.includes(addonPath)
    ) {
      await luaConfig.update(
        "workspace.userThirdParty",
        [...userThirdParty, addonPath],
        targetScope,
      );
    }
    // 检查并更新 Lua 语言服务的项目库路径（workspace.library）
    // 确保游戏官方的 SDK 类型和动态生成的节点树路径被正确加载到编辑器的索引中
    const library: string[] = luaConfig.get<string[]>("workspace.library") || [];
    const desiredLibrary = managedLibraryPaths(
      library,
      sdkPath,
      generatedLibraryPath,
    );
    if (
      !hasGlobalValue(luaConfig, "workspace.library") &&
      !sameStringArray(desiredLibrary, library)
    ) {
      await luaConfig.update(
        "workspace.library",
        desiredLibrary,
        targetScope,
      );
    }
  } catch (e) {
    console.warn("[MinistudioHelper] sumneko.lua config failed:", e);
  }

  try {
    // ministudiohelper插件配置，与上面的LuaLS配置逻辑一致，双重保险
    const miniStudioConfig = vscode.workspace.getConfiguration("ministudiohelper");

    const currentPlugin = miniStudioConfig.get<string>("runtime.plugin");
    if (
      !hasGlobalValue(miniStudioConfig, "runtime.plugin") &&
      currentPlugin !== pluginPath
    ) {
      await miniStudioConfig.update(
        "runtime.plugin",
        pluginPath,
        targetScope,
      );
    }

    const library: string[] =
      miniStudioConfig.get<string[]>("workspace.library") || [];
    const desiredLibrary = managedLibraryPaths(
      library,
      sdkPath,
      generatedLibraryPath,
    );
    if (
      !hasGlobalValue(miniStudioConfig, "workspace.library") &&
      !sameStringArray(desiredLibrary, library)
    ) {
      await miniStudioConfig.update(
        "workspace.library",
        desiredLibrary,
        targetScope,
      );
    }
  } catch (e) {
    console.warn("[MinistudioHelper] MiniStudioHelper config failed:", e);
  }
}

// 环境检查
async function validateEnvironment(): Promise<
  ValidatedEnvironment | undefined
> {
  let miniWorldPaths: MiniWorldPaths | null;
  let isMiniWorldRunning: boolean;
  try {
    [miniWorldPaths, isMiniWorldRunning] = await Promise.all([
      getMiniWorldPaths(),
      checkMiniWorld(),
    ]);
  } catch {
    void vscode.window.showErrorMessage(
      "检测到MiniStudio没有运行，请运行MiniStudio后使用该插件",
    );
    return undefined;
  }

  if (
    !miniWorldPaths?.installPath ||
    !miniWorldPaths.mapPath ||
    !miniWorldPaths.projectPath ||
    !isMiniWorldRunning
  ) {
    void vscode.window.showErrorMessage(
      "检测到MiniStudio没有运行，请运行MiniStudio后使用该插件",
    );
    return undefined;
  }

  const dumpPath = path.join(
    miniWorldPaths.installPath,
    "Bin",
    "dom_dump.json",
  );
  let dump: DomDump;
  try {
    dump = JSON.parse(await fs.promises.readFile(dumpPath, "utf8")) as DomDump;
  } catch {
    void vscode.window.showErrorMessage("[Ministro] 插件未安装或未运行");
    return undefined;
  }

  const project = await getWorkspaceProject();
  const workspaceRootPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const activeMapId = toId(dump.activeMapId);
  const mapOwid = toId(project?.mapOwid);
  const projectName = project?.projectName?.trim();
  if (!project || !projectName || !workspaceRootPath || !activeMapId || !mapOwid) {
    void vscode.window.showErrorMessage("当前工作区异常");
    return undefined;
  }

  if (mapOwid !== activeMapId) {
    void vscode.window.showErrorMessage("请打开当前已激活地图的工作区");
    return undefined;
  }

  return { activeMapId, projectName, dump, dumpPath, workspaceRootPath };
}

/** Uses native filesystem events and only reloads after writes have settled. */
class DomDumpWatcher implements vscode.Disposable {
  private directoryWatcher: fs.FSWatcher | undefined;
  private debounceTimer: NodeJS.Timeout | undefined;
  private reloadInProgress = false;
  private reloadQueued = false;
  private lastSignature: string | undefined;

  public constructor(
    private readonly dumpPath: string,
    private readonly provider: MiniStudioNodeTreeProvider,
    private readonly treeView: vscode.TreeView<MiniStudioTreeItem>,
    private readonly nodeTreePath: string,
  ) {}

  public start(): void {
    // Watch the containing directory so atomic replacement of dom_dump.json
    // also produces an event on Windows.
    try {
      const directory = path.dirname(this.dumpPath);
      const fileName = path.basename(this.dumpPath).toLowerCase();
      this.directoryWatcher = fs.watch(
        directory,
        { persistent: false },
        (_event, changed) => {
          if (changed && changed.toString().toLowerCase() !== fileName) {
            return;
          }
          this.scheduleReload();
        },
      );
      this.directoryWatcher.on("error", () => {
        this.directoryWatcher?.close();
        this.directoryWatcher = undefined;
      });
    } catch {
      // Tree updates are supplementary and must not affect the language server.
    }
  }

  public dispose(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    this.directoryWatcher?.close();
  }

  private scheduleReload(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.reload();
    }, DOM_DUMP_DEBOUNCE_MS);
  }

  private async reload(): Promise<void> {
    if (this.reloadInProgress) {
      this.reloadQueued = true;
      return;
    }

    this.reloadInProgress = true;
    try {
      const loaded = await this.readStableDump();
      if (!loaded || loaded.signature === this.lastSignature) {
        return;
      }

      this.lastSignature = loaded.signature;
      const activeMapId = toId(loaded.dump.activeMapId);
      const activeMap = activeMapId
        ? loaded.dump.maps?.[activeMapId]
        : undefined;

      const rootNode = activeMap?.root || EMPTY_DOM_NODE;
      const nodeTreeChanged = exportNodeTree(this.nodeTreePath, rootNode);

      if (nodeTreeChanged) {
        this.provider.updateRoot(rootNode);
      }
      const project = await getWorkspaceProject();
      this.treeView.title = project?.projectName?.trim() || "MinistudioNodeList";
    } catch {
      // Failed reads are transient while MiniStudio is writing the dump.
    } finally {
      this.reloadInProgress = false;
      if (this.reloadQueued) {
        this.reloadQueued = false;
        this.scheduleReload();
      }
    }
  }

  private async readStableDump(): Promise<
    { dump: DomDump; signature: string } | undefined
  > {
    for (let attempt = 0; attempt < DOM_DUMP_READ_RETRIES; attempt += 1) {
      try {
        const before = await fs.promises.stat(this.dumpPath);
        const contents = await fs.promises.readFile(this.dumpPath, "utf8");
        const after = await fs.promises.stat(this.dumpPath);
        const beforeSignature = fileSignature(before);
        const afterSignature = fileSignature(after);
        if (beforeSignature !== afterSignature) {
          await delay(50);
          continue;
        }
        return {
          dump: JSON.parse(contents) as DomDump,
          signature: afterSignature,
        };
      } catch {
        await delay(50);
      }
    }
    return undefined;
  }
}

function formatDomNode(node: DomNode): Record<string, any> {
  const result: Record<string, any> = {};
  if (node.className) {
    result["__type"] = node.className;
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      if (child.name) {
        result[child.name] = formatDomNode(child);
      }
    }
  }

  return result;
}

function getChildren(node: DomNode): DomNode[] {
  return Array.isArray(node.children) ? node.children : [];
}

function getVisibleRootNodes(root: DomNode): DomNode[] {
  const nodesByName = new Map<string, DomNode>();
  for (const node of getChildren(root)) {
    if (typeof node.name === "string" && !nodesByName.has(node.name)) {
      nodesByName.set(node.name, node);
    }
  }
  return ROOT_NODE_ORDER.flatMap((name) => {
    const node = nodesByName.get(name);
    return node ? [node] : [];
  });
}

function isScriptNode(node: DomNode): boolean {
  return (
    typeof node.className === "string" &&
    SCRIPT_NODE_CLASSES.has(node.className)
  );
}

function getChildScriptDirectory(item: MiniStudioTreeItem): string {
  const segment = getNodePathSegment(item.node);
  return segment
    ? path.join(item.scriptParentPath, segment)
    : item.scriptParentPath;
}

function getNodePathSegment(node: DomNode): string | undefined {
  const name = node.name;
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.includes(path.sep) ||
    name.includes("/") ||
    name.includes("\\")
  ) {
    return undefined;
  }
  return name;
}

async function openScript(context?: ScriptOpenContext): Promise<void> {
  if (!context || !isScriptNode(context.node)) {
    return;
  }

  const scriptName = getNodePathSegment(context.node);
  if (!scriptName) {
    return;
  }
  const scriptUri = vscode.Uri.file(
    path.join(context.scriptParentPath, `${scriptName}.lua`),
  );
  try {
    const document = await vscode.workspace.openTextDocument(scriptUri);
    await vscode.window.showTextDocument(document, { preview: true });
  } catch {
    void vscode.window.showWarningMessage("未找到该节点对应的脚本文件");
  }
}

// 折叠资源管理器文件夹
// 失败则跳过
function collapseExplorerFolders(): void {
  void vscode.commands
    .executeCommand("workbench.files.action.collapseExplorerFolders")
    .then(undefined, () => undefined);
}

function copyTreeItemValue(
  item: MiniStudioTreeItem | undefined,
  key: "name" | "className",
): Thenable<void> | undefined {
  if (!item) {
    return undefined;
  }
  const value =
    key === "name"
      ? item.node.name || item.node.className || "SandboxNode"
      : item.node.className || "SandboxNode";
  return vscode.env.clipboard.writeText(value);
}

function fileSignature(stat: fs.Stats): string {
  return `${stat.size}:${stat.mtimeMs}`;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function getWorkspaceProject(): Promise<ProjectFile | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length !== 1) {
    return undefined;
  }

  try {
    const entries = await vscode.workspace.fs.readDirectory(folders[0].uri);
    const projects = entries.filter(
      ([name, type]) =>
        type === vscode.FileType.File &&
        name.toLowerCase().endsWith(".project"),
    );
    if (projects.length !== 1) {
      return undefined;
    }

    const projectUri = vscode.Uri.joinPath(folders[0].uri, projects[0][0]);
    const contents = await vscode.workspace.fs.readFile(projectUri);
    return JSON.parse(Buffer.from(contents).toString("utf8")) as ProjectFile;
  } catch {
    return undefined;
  }
}

function toId(value: string | number | undefined): string | undefined {
  if (typeof value === "string" && value.trim() !== "") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

/** Reads the MiniWorldStudio registry entries needed by the extension. */
export async function getMiniWorldPaths(): Promise<MiniWorldPaths | null> {
  const parentKey = new Winreg({
    hive: Winreg.HKLM,
    key: "\\SOFTWARE\\MiniWorldStudio",
  });

  return new Promise((resolve) => {
    parentKey.keys((error: Error | null, subKeys?: RegistryKey[]) => {
      if (error || !subKeys || subKeys.length === 0) {
        resolve(null);
        return;
      }

      const targetKey = subKeys
        .slice()
        .sort((left, right) => right.key.localeCompare(left.key))[0];
      targetKey.values((valueError: Error | null, values?: RegistryValue[]) => {
        if (valueError || !values) {
          resolve(null);
          return;
        }

        const result: MiniWorldPaths = {
          installPath: "",
          mapPath: "",
          projectPath: "",
        };
        for (const item of values) {
          if (item.name === "InstallPath")
            result.installPath = item.value.trim();
          if (item.name === "MapPath") result.mapPath = item.value.trim();
          if (item.name === "ProjectPath")
            result.projectPath = item.value.trim();
        }
        resolve(
          result.installPath && result.mapPath && result.projectPath
            ? result
            : null,
        );
      });
    });
  });
}

/** Checks the Windows process table for an active MiniWorldStudio process. */
export async function checkMiniWorld(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      "tasklist",
      ["/FI", "IMAGENAME eq MiniWorldStudio.exe", "/FO", "CSV", "/NH"],
      { windowsHide: true },
      (error, stdout) => {
        if (error) {
          resolve(false);
          return;
        }
        resolve(stdout.toLowerCase().includes(MINISTUDIO_PROCESS_NAME));
      },
    );
  });
}

export function deactivate(): void {}
