-- Run LuaLS core without the transport or worker pool. See lsp-test.cjs --core.
local server, temp, addon = arg[1], arg[2], arg[3]
package.path = server .. "/script/?.lua;" .. server .. "/script/?/init.lua;" .. addon .. "/?.lua"
local fs = require "bee.filesystem"
ROOT, LOGPATH, METAPATH = fs.path(server), temp .. "/log", temp .. "/meta"
local util = require "utility"
util.enableCloseFunction()
util.enableFormatString()
log = require "log"
log.init(ROOT, fs.path(LOGPATH .. "/core.log"))
require "tracy"
local await = require "await"
await.disable()
await.setErrorHandle(function(e) error(e) end)
require "vm"
local client = require "client"
client.info = {capabilities={}, initializationOptions={workspaceTrusted=true}}
client.setReady()
local files = require "files"
local ws = require "workspace"
local config = require "config"
local furi = require "file-uri"
local root = furi.encode(temp .. "/map")
ws.create(root,"Test")
local scp = ws.folders[1]
scp:set("ready",true)
scp:addLink(furi.encode(addon .. "/sdk_types"))
config.setByScope(scp, "Lua.runtime.version", "Lua 5.1")
config.setByScope(scp, "Lua.diagnostics.severity", {["assign-type-mismatch"]="Error",["param-type-mismatch"]="Error"})
local env = setmetatable({}, {__index=_G})
assert(loadfile(addon .. "/plugin.lua","t",env))(nil,root)
scp:set("pluginInterfaces",{env})
local function add(folder)
    for p, attr in fs.pairs(fs.path(folder)) do
        if attr:is_directory() then add(p:string())
        elseif p:string():match("%.lua$") then
            local uri = furi.encode(p:string())
            files.setText(uri,assert(util.loadFile(p:string())),true)
            assert(files.getState(uri))
        end
    end
end
for dir, attr in fs.pairs(fs.path(server.."/meta")) do
    if attr:is_directory() and dir:string():match("Lua 5%.1 ") then
        scp:addLink(furi.encode(dir:string()))
        add(dir:string())
        break
    end
end
add(addon .. "/sdk_types")
add(temp .. "/map")
local function doc(n) return root .. "/data/scriptFiles/game/MainStorage/" .. n .. "/Test.lua" end
local uri = doc("A")
files.open(uri)
local state = assert(files.getState(uri))
local function pos(line,character)
    return require("proto.converter").unpackPosition(state,{line=line,character=character})
end
local function hover(n, line)
    return tostring((require("core.hover").byUri(doc(n),pos(line,7),1)))
end
local results = {}
for _, line in ipairs({0,1,3,4,5,6,10,11,12}) do
    results[line] = hover("A",line)
    print(line, results[line]:sub(1,160))
end
local b = hover("B",1)
print("B",b)
local def = require("core.definition")(uri,pos(1,31)) or {}
local target
for _, value in ipairs(def) do
    target = require("parser.guide").getUri(value.target)
    print("definition",target)
end
local items = require("core.completion").completion(uri,pos(10,22)) or {}
local found
for _, item in ipairs(items) do if item.label == "answer" then found = true end end
local sig = require("core.signature")(uri,pos(4,34)) or {}
print("completion",#items,found,"signature",#sig)
local issues = {}
require("core.diagnostics")(uri,false,function(d)
    local p = require("proto.converter").packPosition(state,d.start)
    print("issue",p.line,d.level,d.code,d.message:sub(1,95))
    issues[p.line] = d
end,nil,true)
assert(results[0]:find("Node.A",1,true))
assert(results[1]:find("answer") and results[3]:find("label") and results[5]:find("answer"))
assert(results[6]:find("Node.A",1,true) and results[11]:find("Camera") and results[12]:find("PlayerGui"))
assert(b:find("label"))
assert(target and target:find("A/Config.lua",1,true))
assert(found and #sig > 0)
assert(issues[9] and issues[9].level == 1)
assert(issues[7] and issues[7].code == "undefined-field")
local function edit(source)
    files.setText(uri,source,true)
    state=assert(files.getState(uri))
end
local function complete(prefix, name)
    edit(prefix .. "')")
    local choices = require("core.completion").completion(uri,pos(0,#prefix)) or {}
    for _,item in ipairs(choices) do
        if item.label:find(name,1,true) then return end
    end
    error("missing completion "..name.." in "..prefix)
end
complete("local x = game:GetService('","MainStorage")
complete("local x = script.Parent:WaitForChild('","Config")
edit([==[local parent = script.Parent
local sample = [=[require(parent.Config)]=]
--[=[require(parent.Config)]=]
local x = require(parent:WaitForChild("Config", 2))
do
    local parent = other
    local x = require(parent.Config)
end
local y = require(parent:NotAMethod("Config"))
local require = other
local z = require(parent.Config)]==])
local calls = state.ast.state.specials.require
local linked = 0
for _, fn in ipairs(calls) do
    if fn.parent.type == "call" and fn.parent.args[1].type == "string" then
        linked = linked + 1
        assert(fn.parent.args[1][1]=="ministudio:game/MainStorage/A/Config")
    end
end
assert(linked == 1)
print("LuaLS core OK")
