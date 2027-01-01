---@meta

--- 当前正在执行的脚本节点自身。
---@type Script|LocalScript|ModuleScript
script = nil

--- MiniStudio 允许以节点加载模块。动态查找返回 SandboxNode，具体节点由扩展检查。
---@param target SandboxNode|string
---@return unknown
function require(target) end

---@param value number
---@param lower number
---@param upper number
---@return number
function math.clamp(value, lower, upper) end
