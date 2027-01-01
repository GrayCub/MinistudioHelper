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
import { Project } from "./project";
import { DomNode, validRoot, scripts } from "./tree";
import Winreg from "winreg";

const NODE_TREE_VIEW_ID = "ministudiohelper.ministudionodetree";
const MINISTUDIO_PROCESS_NAME = "miniworldstudio.exe";
const DOM_DUMP_DEBOUNCE_MS = 50;
const DOM_DUMP_READ_RETRIES = 3;
const NODE_ICON_CACHE = new Map<string, vscode.ThemeIcon | vscode.Uri>();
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

  const root = environment.dump.maps?.[environment.activeMapId]?.root;
  if (!validRoot(root)) {
    void vscode.window.showErrorMessage("[Ministro] 节点树不完整，已保留上次索引");
    return;
  }
  const project = new Project(environment.workspaceRootPath, root);
  context.subscriptions.push(project);
  try {
    await project.start();
  } catch (error) {
    void vscode.window.showErrorMessage("[Ministro] 生成节点索引失败 " + String(error));
    return;
  }
  try { await setupLuaLs(context.extensionPath); }
  catch (error) { console.warn("[MinistudioHelper] 配置失败", error); }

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
    const provider = new MiniStudioNodeTreeProvider(
      root,
      context.extensionPath,
      path.join(environment.workspaceRootPath, "data", "scriptFiles", "game"),
    );
    // 创建侧边栏视图，并设置标题
    const treeView = vscode.window.createTreeView(NODE_TREE_VIEW_ID, {
      treeDataProvider: provider,
      showCollapseAll: true,
    });
    treeView.title = environment.projectName;
    // 启动文件监视器
    const dumpWatcher = new DomDumpWatcher(
      environment.dumpPath,
      provider,
      project,
      environment.activeMapId,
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

function isManagedSdkPath(value: string): boolean {
  const normalized = path.normalize(value).toLowerCase();
  return normalized.endsWith(path.join("luals-addon", "sdk_types").toLowerCase());
}

function managedLibraryPaths(
  current: string[],
  sdkPath: string,
  generatedLibraryPath: string | undefined,
): string[] {
  const result = current.filter((entry) => !isManagedSdkPath(entry)
    && (!generatedLibraryPath || path.normalize(entry).toLowerCase() !== path.normalize(generatedLibraryPath).toLowerCase()));
  result.push(sdkPath);
  if (generatedLibraryPath && !result.includes(generatedLibraryPath)) {
    result.push(generatedLibraryPath);
  }
  return result;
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
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) { return; }
  const config = vscode.workspace.getConfiguration("Lua", folder.uri);
  const addon = path.join(extensionPath, "luals-addon");
  const plugin = path.join(addon, "plugin.lua");
  const library = managedLibraryPaths(config.get<string[]>("workspace.library", []),
    path.join(addon, "sdk_types"), path.join(folder.uri.fsPath, ".ministudio"));
  const set = async (key: string, value: unknown) => {
    if (!hasGlobalValue(config, key) && JSON.stringify(config.get(key)) !== JSON.stringify(value)) {
      await config.update(key, value, vscode.ConfigurationTarget.Workspace);
    }
  };
  const current = config.get<string | string[]>("runtime.plugin");
  const managed = (file: string) => /[\\/]luals-addon[\\/]plugin\.lua$/i.test(file);
  if (!current || (Array.isArray(current) && current.length === 0) || (typeof current === "string" && managed(current))) {
    await set("runtime.plugin", plugin);
  } else if (Array.isArray(current) && current.some(managed)) {
    await set("runtime.plugin", current.map(file => managed(file) ? plugin : file));
  } else {
    void vscode.window.showWarningMessage("Lua.runtime.plugin 已由其他插件配置，请手动加入 " + plugin);
  }
  await set("workspace.library", library);
  // 迁移旧版写进工作区的镜像路径，保留用户自定义值。
  const legacy = vscode.workspace.getConfiguration("ministudiohelper", folder.uri);
  const oldPlugin = legacy.inspect<string>("runtime.plugin")?.workspaceValue;
  const oldLibrary = legacy.inspect<string[]>("workspace.library")?.workspaceValue;
  if (oldPlugin && managed(oldPlugin) && oldPlugin !== plugin) {
    await legacy.update("runtime.plugin", plugin, vscode.ConfigurationTarget.Workspace);
  }
  if (oldLibrary?.some(isManagedSdkPath)) {
    const next = managedLibraryPaths(oldLibrary, path.join(addon, "sdk_types"), path.join(folder.uri.fsPath, ".ministudio"));
    if (JSON.stringify(next) !== JSON.stringify(oldLibrary)) {
      await legacy.update("workspace.library", next, vscode.ConfigurationTarget.Workspace);
    }
  }
  const thirdParty = config.get<string[]>("workspace.userThirdParty", []);
  await set("workspace.userThirdParty", [...thirdParty.filter(p => !/[\\/]graycub\.ministudiohelper-[^\\/]+[\\/]luals-addon$/i.test(p) && p !== addon), addon]);
  if (fs.existsSync(path.join(folder.uri.fsPath, "data/scriptFiles/game")) &&
      fs.existsSync(path.join(folder.uri.fsPath, "Nodes/ServiceNodes"))) {
    const ignore = config.get<string[]>("workspace.ignoreDir", []);
    await set("workspace.ignoreDir", [...new Set([...ignore, "Nodes/ServiceNodes"])]);
  }
  const severity = config.inspect<Record<string, string>>("diagnostics.severity");
  if (!severity?.globalValue) {
    const levels = { "param-type-mismatch": "Error", "assign-type-mismatch": "Error",
      "return-type-mismatch": "Error", ...severity?.workspaceValue };
    if (JSON.stringify(levels) !== JSON.stringify(severity?.workspaceValue)) {
      await config.update("diagnostics.severity", levels, vscode.ConfigurationTarget.Workspace);
    }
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
  const dump = (await readStableDump(dumpPath))?.dump;
  if (!dump) {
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
  private disposed = false;
  private lastSignature: string | undefined;

  public constructor(
    private readonly dumpPath: string,
    private readonly provider: MiniStudioNodeTreeProvider,
    private readonly project: Project,
    private readonly expectedMapId: string,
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
      this.scheduleReload();
      this.directoryWatcher.on("error", (error) => {
        console.warn("[Ministro] 监听中断", error);
        this.directoryWatcher?.close();
        this.directoryWatcher = undefined;
      });
    } catch {
      // Tree updates are supplementary and must not affect the language server.
    }
  }

  public dispose(): void {
    this.disposed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    this.directoryWatcher?.close();
  }

  private scheduleReload(): void {
    if (this.disposed) { return; }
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
      const loaded = await readStableDump(this.dumpPath);
      if (!loaded || loaded.signature === this.lastSignature) {
        return;
      }

      if (toId(loaded.dump.activeMapId) !== this.expectedMapId) { return; }
      const root = loaded.dump.maps?.[this.expectedMapId]?.root;
      if (!validRoot(root) || this.disposed) { return; }
      this.project.update(root);
      this.provider.updateRoot(root);
      this.lastSignature = loaded.signature;
    } catch (error) {
      console.warn("[Ministro] 节点树更新失败", error);
    } finally {
      this.reloadInProgress = false;
      if (this.reloadQueued) {
        this.reloadQueued = false;
        this.scheduleReload();
      }
    }
  }
}

async function readStableDump(dumpPath: string): Promise<
  { dump: DomDump; signature: string } | undefined
> {
  for (let attempt = 0; attempt < DOM_DUMP_READ_RETRIES; attempt += 1) {
    try {
      const before = await fs.promises.stat(dumpPath);
      const contents = await fs.promises.readFile(dumpPath, "utf8");
      const after = await fs.promises.stat(dumpPath);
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
    scripts.has(node.className)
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
            {result.installPath = item.value.trim();}
          if (item.name === "MapPath") {result.mapPath = item.value.trim();}
          if (item.name === "ProjectPath")
            {result.projectPath = item.value.trim();}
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
