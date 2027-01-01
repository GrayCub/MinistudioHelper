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

-- 只解释静态节点路径。LuaLS 已经处理了注释、长字符串、局部变量及其作用域。
local M = {}
local function child(base, name)
    if not base or type(name) ~= "string" or name == "" or name:find("[/\\%c]") then return end
    if name == "Parent" or name == "parent" then return base:match("^(.*)/[^/]+$") end
    return base .. "/" .. name
end

function M.path(expr, scriptPath, aliases, depth)
    depth = (depth or 0) + 1
    if not expr or depth > 48 then return end
    local function resolve(node) return M.path(node, scriptPath, aliases, depth) end
    local kind = expr.type
    if kind == "select" and expr.sindex == 1 then return resolve(expr.vararg) end
    if kind == "paren" then return resolve(expr.exp) end
    if kind == "getglobal" then
        if expr[1] == "script" then return scriptPath end
        if expr[1] == "game" then return "game" end
        if expr[1] == "_G" then return "_G" end
        return aliases[expr[1]] or ("_G/" .. expr[1])
    end
    if kind == "getlocal" and expr.node then
        local value = expr.node.value
        for _, ref in ipairs(expr.node.ref or {}) do
            if ref.type == "setlocal" and ref.start < expr.start then
                -- 分支赋值无法静态确定。
                if ref.parent ~= expr.node.parent then return end
                value = ref.value
            end
        end
        return resolve(value)
    end
    if kind == "getfield" or kind == "getindex" then
        local key = expr.field or expr.index
        if not key or (key.type ~= "field" and key.type ~= "string") then return end
        local result = child(resolve(expr.node), key[1])
        if result and result:sub(1, 3) == "_G/" then
            return aliases[result:sub(4):gsub("/", ".")] or result
        end
        return result
    end
    if kind == "call" and expr.node and expr.node.type == "getglobal"
        and expr.node[1] == "require" and expr.args and #expr.args == 1 then
        local arg = expr.args[1]
        local path = arg.type == "string" and arg[1]:match("^ministudio:(.+)$") or resolve(arg)
        return path and aliases["@" .. path]
    end
    if kind == "call" and expr.node and expr.node.type == "getmethod" then
        local method = expr.node.method and expr.node.method[1]
        local args = expr.args
        local name = args and args[2] -- LuaLS 插入的 self 占第一个参数
        if not name or name.type ~= "string" then return end
        local base = resolve(expr.node.node)
        if (method == "GetService" and base == "game" and #args == 2)
            or (method == "FindFirstChild" and #args == 2)
            or (method == "WaitForChild" and #args <= 3) then
            return child(base, name[1])
        end
    end
end

function M.stringPath(name, scriptPath)
    if not name:match("^game%.") and not name:match("^script%.") then return end
    local base = name:match("^script%.") and scriptPath or "game"
    for part in name:gmatch("%.([^.]+)") do base = child(base, part) end
    return base
end

return M
