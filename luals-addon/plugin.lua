--[[
Copyright (C) 2026 阴阳灰仔 (GrayCub)

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.
]]

local _, workspace = ...
local uri = require "file-uri"
local json = require "json"
local nodes = require "node_require"
local root = uri.decode(workspace):gsub("\\", "/")
local source = root .. "/data/scriptFiles/"
local indexFile = root .. "/.ministudio/node_index.json"
local index

local function loadIndex()
    if index then return index end
    local file = io.open(indexFile, "rb")
    if not file then return end
    local text = file:read("a")
    file:close()
    local ok, data = pcall(json.decode, text)
    if ok and type(data) == "table" and type(data.scripts) == "table"
        and type(data.aliases) == "table" then
        index = data
        return index
    end
end

local function relative(file)
    local path = uri.decode(file):gsub("\\", "/")
    if path:sub(1, #source):lower() ~= source:lower() then return end
    return path:sub(#source + 1):match("^(game/.+)%.lua$")
end

-- 只给 LuaLS 提供局部 script 绑定，源码和用户行号由 diff 映射保留。
function OnSetText(file, text)
    if file:sub(-16) == "/node_tree.d.lua" then index = nil end
    if not text:find("%f[%w_]script%f[^%w_]") then return end
    local path = relative(file)
    if not path then return end
    local parts = { "local script = game" }
    for part in path:gmatch("/([^/]+)") do
        parts[#parts+1] = ("[%q]"):format(part)
    end
    return {{ start = 1, finish = 0, text = table.concat(parts) .. "\n" }}
end

function OnTransformAst(file, ast)
    local calls = ast.state and ast.state.specials and ast.state.specials.require
    if not calls then return end
    local path = relative(file)
    if not path then return end
    local data = loadIndex()
    if not data then return end
    for _, fn in ipairs(calls) do
        local call = fn.parent
        if fn.type == "getglobal" and fn[1] == "require" and call and call.type == "call"
            and call.node == fn and call.args and #call.args == 1 then
            local arg = call.args[1]
            local target
            if arg.type == "string" then
                target = nodes.stringPath(arg[1], path)
            else
                target = nodes.path(arg, path, data.aliases)
            end
            if target and data.scripts[target] == "ModuleScript" then
                -- LuaLS 按名字缓存 require。用完整路径区分不同目录中的同名模块。
                call.args[1] = {
                    type = "string", start = arg.start, finish = arg.finish,
                    parent = call.args, [1] = "ministudio:" .. target, [2] = '"'
                }
            end
        end
    end
end

function ResolveRequire(_, name)
    if type(name) ~= "string" then return end
    local target = name:match("^ministudio:(game/.+)$")
    if not target or target:find("[\\:%c]") or target:find("/%.%.?/") then return end
    local data = loadIndex()
    if data and data.scripts[target] == "ModuleScript" then
        return { uri.encode(source .. target .. ".lua") }
    end
end
