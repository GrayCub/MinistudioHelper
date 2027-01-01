---@meta

--- 在客户端与服务端之间调用函数并等待结果。
---@class RemoteFunction : SandboxNode
---@field OnServerInvoke fun(clientUin: number, ...: any): any
---@field OnClientInvoke fun(...: any): any
local RemoteFunction = {}

---@param clientUin number
---@param ... any
---@return any ...
function RemoteFunction:InvokeClient(clientUin, ...) end

---@param ... any
---@return any ...
function RemoteFunction:InvokeServer(...) end

return RemoteFunction
