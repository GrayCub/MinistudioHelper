import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { diagnose, exportedAliases } from "./analysis";
import { Aliases, DomNode, generate, publish } from "./tree";

export class Project implements vscode.Disposable {
  private readonly diagnostics = vscode.languages.createDiagnosticCollection("MiniStudio");
  private readonly subscriptions: vscode.Disposable[] = [this.diagnostics];
  private readonly source: string;
  private readonly exports = new Map<string, Aliases>();
  private paths = new Map<string, string>();
  private aliases: Aliases = {};
  private readonly pending = new Map<vscode.TextDocument, NodeJS.Timeout>();
  private refreshTimer?: NodeJS.Timeout;
  private disposed = false;

  constructor(private directory: string, private root: DomNode) {
    this.source = path.join(directory, "data", "scriptFiles");
  }

  async start() {
    const pattern = new vscode.RelativePattern(this.directory, "data/scriptFiles/game/**/*.lua");
    const files = await vscode.workspace.findFiles(pattern, null);
    for (let i = 0; i < files.length; i += 16) {
      await Promise.all(files.slice(i, i + 16).map(file => this.readAliases(file)));
    }
    this.update(this.root);
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    const rescan = async (file: vscode.Uri) => {
      const previous = this.exports.get(file.fsPath);
      await this.readAliases(file);
      if (this.disposed || JSON.stringify(previous) === JSON.stringify(this.exports.get(file.fsPath))) { return; }
      this.refresh();
    };
    this.subscriptions.push(watcher, watcher.onDidCreate(rescan), watcher.onDidChange(rescan),
      watcher.onDidDelete(file => { if (this.exports.delete(file.fsPath)) { this.refresh(); } }),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration("ministudiohelper")) { this.refresh(); }
      }),
      vscode.workspace.onDidOpenTextDocument(doc => this.check(doc)),
      vscode.workspace.onDidCloseTextDocument(doc => {
        clearTimeout(this.pending.get(doc));
        this.pending.delete(doc);
        this.diagnostics.delete(doc.uri);
      }),
      vscode.workspace.onDidChangeTextDocument(e => {
        if (!this.scriptPath(e.document)) { return; }
        const doc = e.document;
        clearTimeout(this.pending.get(doc));
        this.pending.set(doc, setTimeout(() => {
          this.pending.delete(doc);
          this.check(doc);
        }, 180));
      }));
  }

  private async readAliases(file: vscode.Uri) {
    try {
      const script = path.relative(this.source, file.fsPath).replaceAll("\\", "/").slice(0, -4);
      const aliases = exportedAliases(await fs.promises.readFile(file.fsPath, "utf8"), script);
      if (Object.keys(aliases).length) { this.exports.set(file.fsPath, aliases); }
      else { this.exports.delete(file.fsPath); }
    } catch (error) {
      console.warn("[MinistudioHelper] 读取别名失败", file.fsPath, error);
    }
  }

  private refresh() {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      try { this.update(this.root); }
      catch (error) { console.warn("[MinistudioHelper] 更新节点索引失败", error); }
    }, 100);
  }

  update(root: DomNode) {
    const aliases: Aliases = Object.create(null);
    const conflicts = new Set<string>();
    for (const values of this.exports.values()) {
      for (const [key, value] of Object.entries(values)) {
        if (aliases[key] && aliases[key] !== value) { conflicts.add(key); }
        aliases[key] = value;
      }
    }
    for (const key of conflicts) { delete aliases[key]; }
    const custom = vscode.workspace.getConfiguration("ministudiohelper").get<Aliases>("nodeAliases", {});
    for (const [key, value] of Object.entries(custom)) {
      if (typeof value === "string" && /^game(\.[\w]+)+$/.test(value)) {
        aliases[key.replace(/^_G\./, "")] = value.replaceAll(".", "/");
      }
    }
    const result = generate(root, aliases);
    publish(path.join(this.directory, ".ministudio"), result.files);
    this.root = root;
    this.paths = result.paths;
    this.aliases = aliases;
    this.checkOpen();
  }

  private scriptPath(doc: vscode.TextDocument) {
    if (doc.uri.scheme !== "file" || doc.languageId !== "lua") { return; }
    const file = path.relative(this.source, doc.uri.fsPath).replaceAll("\\", "/");
    if (file.startsWith("game/") && file.endsWith(".lua")) { return file.slice(0, -4); }
  }

  private checkOpen() {
    for (const doc of vscode.workspace.textDocuments) { this.check(doc); }
  }

  private check(doc: vscode.TextDocument) {
    const script = this.scriptPath(doc);
    if (!script || doc.isClosed) { return; }
    if (!vscode.workspace.getConfiguration("ministudiohelper").get("diagnostics", true)) {
      this.diagnostics.delete(doc.uri);
      return;
    }
    const issues = diagnose(doc.getText(), script, this.paths, this.aliases);
    this.diagnostics.set(doc.uri, issues.map(issue => {
      const range = new vscode.Range(doc.positionAt(issue.range[0]), doc.positionAt(issue.range[1]));
      const diag = new vscode.Diagnostic(range, issue.message,
        issue.error ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
      diag.source = "MiniStudio";
      diag.code = issue.code;
      return diag;
    }));
  }

  dispose() {
    this.disposed = true;
    for (const timer of this.pending.values()) { clearTimeout(timer); }
    clearTimeout(this.refreshTimer);
    for (const item of this.subscriptions) { item.dispose(); }
  }
}
