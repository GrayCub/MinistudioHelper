---@meta

---@class RemoteServerNotify : SBXSignal
local RemoteServerNotify = {}

---@param callback fun(clientUin: number, ...: any)
---@return SBXConnection
function RemoteServerNotify:Connect(callback) end

--- 在客户端与服务端之间发送单向消息。
---@class RemoteEvent : SandboxNode
---@field OnClientNotify SBXSignal 客户端收到的事件
---@field OnServerNotify RemoteServerNotify 服务端收到的事件，首个参数为发送者 UIN
local RemoteEvent = {}

---@param ... any
function RemoteEvent:FireServer(...) end

---@param uin number
---@param ... any
function RemoteEvent:FireClient(uin, ...) end

---@param ... any
function RemoteEvent:FireAllClients(...) end

return RemoteEvent
