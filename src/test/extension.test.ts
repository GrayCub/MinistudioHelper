import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as path from "node:path";
import * as fs from "node:fs";
import { DomNode, generate, publish, validRoot } from "../tree";
import { exportedAliases, diagnose } from "../analysis";

const node = (name: string, className = "SandboxNode", children: DomNode[] = []): DomNode =>
  ({name, className, children});
const root = node("game", "GameNode", [
  node("MainStorage", "MainStorage", [node("Run", "LocalScript"), node("Config", "ModuleScript"),
    node("素材 1", "SandboxNode", [node("end", "ModuleScript")]),
    node("test", "ModuleScript"), node("test", "LocalScript")]),
  node("StarterGui", "StarterGui", [node("Hud", "UIRoot")]),
]);
const script = "game/MainStorage/Run";
const aliases = exportedAliases('Framework = {}\nFramework.Store = game:GetService("MainStorage")\nreturn Framework', "game/MainStorage/Global");
const {files, paths} = generate(root, aliases);
const check = (text: string) => diagnose(text, script, paths, aliases).map(issue => issue.code);

describe("MiniStudio node index", () => {
  it("keeps the SDK leaf type, script parent and virtual GUI path", () => {
    assert.ok(validRoot(root));
    assert.equal(validRoot({children: [null]}), false);
    assert.equal(paths.get("game/Players/LocalPlayer/PlayerGui/Hud"), "Studio.UIRoot");
    const dts = [...files.values()].join("\n");
    assert.match(dts, /---@field Parent Node\.MainStorage/);
    assert.match(dts, /\["素材 1"\]/);
    assert.match(dts, /\["end"\] Node\./);
    assert.doesNotMatch(dts, /__MS_|\[string\] any/);
    assert.equal(paths.get("game/MainStorage/test"), "?");
    assert.ok(!JSON.parse(files.get("node_index.json")!).scripts["game/MainStorage/test"]);
  });

  it("writes changed shards only and leaves unrelated files intact", () => {
    const dir = fs.mkdtempSync(path.resolve("out/tree-"));
    publish(dir,files);
    const file = path.join(dir,"node_tree.d.lua");
    fs.utimesSync(file,100,100);
    publish(dir,files);
    assert.equal(fs.statSync(file).mtimeMs,100000);
    const mine = path.join(dir,"tree_0123456789.d.lua");
    fs.writeFileSync(mine,"-- mine");
    publish(dir,generate(node("game","GameNode")).files);
    assert.equal(fs.readFileSync(mine,"utf8"),"-- mine");
    assert.ok(fs.readdirSync(dir).length < files.size);
  });
});

describe("MiniStudio diagnostics", () => {
  it("identifies global service aliases and returned namespaces", () => {
    assert.equal(aliases["Framework.Store"],"game/MainStorage");
    assert.equal(aliases["@game/MainStorage/Global"],"_G/Framework");
    assert.deepEqual(check("local F = _G.Framework\nrequire(F.Store.Config)"),[]);
    assert.deepEqual(check("local F = _G.Framework\nrequire(F.Store.Run)"),["self-require"]);
  });
  it("reports only resolvable errors and keeps dynamic calls", () => {
    assert.deepEqual(check("require(script.Parent)"),["not-module"]);
    assert.deepEqual(check("require(script.Parent.test)"),["ambiguous-node"]);
    assert.deepEqual(check("require(script.Parent.Nope)"),["missing-node"]);
    assert.deepEqual(check("require(script.Parent:WaitForChild(name))"),[]);
    assert.deepEqual(check("require(script.Parent:WaitForChild('Runtime',2))"),[]);
    assert.deepEqual(check("require(script.Parent:BadMethod('Run'))"),[]);
    assert.deepEqual(check("game:GetService('Typo')"),["unknown-service"]);
  });
  it("ignores shadowed calls, truncated input, comments and long strings", () => {
    assert.deepEqual(check("local require = wrapper\nrequire(script)"),[]);
    assert.deepEqual(check("local a = script\ndo local a = other; require(a) end\nrequire(a)"),["self-require"]);
    assert.deepEqual(check("local str = [=[require(script)]=]\n--[[require(script)]]"),[]);
    assert.deepEqual(check("require(script."),[]);
  });
});
