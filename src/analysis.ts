import type { Aliases } from "./tree";

// luaparse 的 range 与 VS Code 的 offsetAt 均按 UTF-16 计数。
interface Expression {
  type: string;
  range: [number, number];
  name?: string;
  raw?: string;
  isLocal?: boolean;
  indexer?: string;
  index?: Expression;
  base?: Expression;
  identifier?: Expression;
  arguments?: Expression[];
  variable?: Expression;
  variables?: Expression[];
  init?: Expression[];
  body?: Expression[];
  parameters?: Expression[];
}
const lua: {parse(text: string, options: object): Expression} = require("luaparse");

function parse(text: string) {
  try {
    return lua.parse(text.replace(/^\uFEFF/, " "), {
      luaVersion: "5.1", scope: true, ranges: true, comments: false,
    });
  } catch {
    // 编辑中的不完整表达式由 LuaLS 处理。
    return undefined;
  }
}

function literal(node?: Expression) {
  if (node?.type !== "StringLiteral" || !node.raw || !/^['"]/.test(node.raw) || node.raw.includes("\\")) {
    return undefined;
  }
  return node.raw.slice(1, -1);
}

function staticPath(node: Expression | undefined, local: Map<string, string>, aliases: Aliases, script: string): string | undefined {
  if (!node) { return undefined; }
  if (node.type === "Identifier" && node.name) {
    if (node.isLocal) { return local.get(node.name); }
    if (node.name === "script") { return script; }
    if (node.name === "game" || node.name === "_G") { return node.name; }
    return Object.hasOwn(aliases, node.name) ? aliases[node.name] : "_G/" + node.name;
  }
  if (node.type === "CallExpression" && node.base?.name === "require" && !node.base.isLocal) {
    const module = staticPath(node.arguments?.[0], local, aliases, script);
    return module ? aliases["@" + module] : undefined;
  }
  let key: string | undefined;
  let base = node.base;
  if (node.type === "MemberExpression") {
    key = node.identifier?.name;
  } else if (node.type === "IndexExpression") {
    key = literal(node.index);
  } else if (node.type === "CallExpression" && base?.indexer === ":") {
    const method = base.identifier?.name;
    if (!["GetService", "WaitForChild", "FindFirstChild"].includes(method || "")) { return undefined; }
    if ((node.arguments?.length || 0) > (method === "WaitForChild" ? 2 : 1)) { return undefined; }
    key = literal(node.arguments?.[0]);
    base = base.base;
  }
  if (!key || /[\\/]/.test(key)) { return undefined; }
  const parent = staticPath(base, local, aliases, script);
  if (!parent) { return undefined; }
  if (key === "Parent" || key === "parent") { return parent.split("/").slice(0, -1).join("/"); }
  const full = parent + "/" + key;
  const alias = full.slice(3).replaceAll("/", ".");
  return full.startsWith("_G/") && Object.hasOwn(aliases, alias) ? aliases[alias] : full;
}

// 只收集顶层全局赋值，例如 Framework.Storage = game:GetService("MainStorage")。
export function exportedAliases(text: string, script = ""): Aliases {
  const result: Aliases = Object.create(null);
  if (!text.includes("game") || !/\bgame\s*[:.\[]/.test(text)) { return result; }
  const local = new Map<string, string>();
  for (const item of parse(text)?.body || []) {
    if (script && item.type === "ReturnStatement" && item.arguments?.length === 1) {
      const returned = staticPath(item.arguments[0], local, result, "");
      if (returned?.startsWith("_G/") && Object.keys(result).some(k => k.startsWith(returned.slice(3) + "."))) {
        result["@" + script] = returned;
      }
    }
    if (item.type !== "AssignmentStatement" && item.type !== "LocalStatement") { continue; }
    item.variables?.forEach((v, i) => {
      const value = staticPath(item.init?.[i], local, result, "");
      if (v.isLocal && v.name) {
        local.set(v.name, value || "");
      } else {
        const dest = staticPath(v, local, {}, "");
        if (dest?.startsWith("_G/") && value?.startsWith("game/")) {
          result[dest.slice(3).replaceAll("/", ".")] = value;
        }
      }
    });
  }
  return result;
}

export interface Finding {
  range: [number, number];
  code: string;
  message: string;
  error: boolean;
}

export function diagnose(text: string, script: string, paths: Map<string, string>, aliases: Aliases) {
  const results: Finding[] = [];
  if (!text.includes("require") && !text.includes("GetService")) { return results; }
  const tree = parse(text);
  if (!tree) { return results; }
  function visit(node: Expression, scope: Map<string, string>) {
    if (node.body) {
      scope = new Map(scope);
      for (const p of node.parameters || []) { scope.delete(p.name || ""); }
      if (node.variable) { scope.delete(node.variable.name || ""); }
      for (const v of node.variables || []) { scope.delete(v.name || ""); }
    }
    if (node.type === "CallExpression" && node.arguments?.length === 1) {
      const arg = node.arguments[0];
      const fn = node.base;
      if (fn?.name === "require" && !fn.isLocal) {
        const target = staticPath(arg, scope, aliases, script);
        if (target && (target === "game" || target.startsWith("game/"))) {
          const kind = paths.get(target);
          if (target === script) {
            results.push({range: arg.range, code: "self-require", message: "脚本不能加载自身", error: true});
          } else if (kind === "?") {
            results.push({range: arg.range, code: "ambiguous-node", message: "节点重名，无法唯一确定模块", error: false});
          } else if (kind && kind !== "ModuleScript") {
            results.push({range: arg.range, code: "not-module", message: "require 需要 ModuleScript，当前为 " + kind, error: true});
          } else if (!kind && !text.slice(...arg.range).includes("WaitForChild")) {
            results.push({range: arg.range, code: "missing-node", message: "静态节点树中未找到 " + target, error: false});
          }
        }
      }
      const name = literal(arg);
      if (name && fn?.indexer === ":" && fn.identifier?.name === "GetService"
        && staticPath(fn.base, scope, aliases, script) === "game" && !paths.has("game/" + name)) {
        results.push({range: arg.range, code: "unknown-service", message: "当前地图未导出服务 " + name, error: false});
      }
    }
    for (const value of Object.values(node)) {
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child?.type) { visit(child, scope); }
      }
    }
    if (node.type === "LocalStatement" || node.type === "AssignmentStatement") {
      const values = node.init?.map(v => staticPath(v, scope, aliases, script));
      node.variables?.forEach((v, i) => {
        if (v.isLocal && v.name) { scope.set(v.name, values?.[i] || ""); }
      });
    }
  }
  visit(tree, new Map());
  return results;
}
