local run = game:GetService("RunService")
local json = require(script.dkjson)
local schedule = require(script.TimerMgr)
local output = "dom_dump.json"

-- 重载只释放自己持有的连接。
if _G.MinistroStop then _G.MinistroStop() end
local listeners, controls = {}, {}
local debugEnabled, lastMap, requestSave

local function disconnect(list)
    for _, conn in ipairs(list) do
        pcall(function() conn:Disconnect() end)
    end
end

_G.MinistroStop = function()
    disconnect(controls)
    for _, list in pairs(listeners) do disconnect(list) end
    controls, listeners = {}, {}
end

local function watch(node)
    if listeners[node] then return end
    local list = {}
    listeners[node] = list
    list[1] = node.ChildAdded:Connect(requestSave)
    list[2] = node.ChildRemoved:Connect(requestSave)
    list[3] = node.AttributeChanged:Connect(function(attr)
        if attr == "Name" then requestSave() end
    end)
end

-- 按最终层级取一次快照，移动事件的先后顺序不影响结果。
local function snapshot(node, seen)
    assert(not seen[node], "重复节点")
    seen[node] = true
    watch(node)
    local name = node.Name
    local result = {
        id = tostring(node.ID), className = tostring(node.ClassType),
        name = name and name ~= "" and name or tostring(node.ClassType),
        children = {}
    }
    for i, child in ipairs(node:GetChildren() or {}) do
        result.children[i] = snapshot(child, seen)
    end
    return result
end

local function write(path, text)
    local f = assert(io.open(path, "wb"))
    local ok, err = f:write(text)
    local closed, closeError = f:close()
    assert(ok, err)
    assert(closed, closeError)
end

local function publish(text)
    -- 部分 Windows 沙盒不支持替换已有文件，保留直接写兼容路径。
    if os and os.rename and os.remove then
        local tmp = output .. ".tmp"
        local ok, replaced = pcall(function()
            write(tmp, text)
            return os.rename(tmp, output)
        end)
        if ok and replaced then return end
        pcall(os.remove, tmp)
    end
    write(output, text)
end

local function currentMap()
    local id = run:GetCurMapOwid()
    return id and tostring(id) or ""
end

local function sync()
    local id, seen = currentMap(), {}
    assert(id ~= "", "地图尚未就绪")
    local root = snapshot(game, seen)
    for node, list in pairs(listeners) do
        if not seen[node] then
            disconnect(list)
            listeners[node] = nil
        end
    end
    local text = json.encode({
        version = "1.1.0", activeMapId = id, maps = { [id] = {root = root} }
    })
    assert(currentMap() == id, "正在切换地图")
    publish(text)
    lastMap = id
    if debugEnabled then print("[Ministro] 已更新地图 " .. id) end
end

requestSave, controls[1] = schedule(sync, function() return currentMap() ~= lastMap end)
local button = plugin:AddContextMenuButton("[Ministro] 调试日志: 关闭")
controls[2] = button.Click:Connect(function()
    debugEnabled = not debugEnabled
    button.Text = "[Ministro] 调试日志: " .. (debugEnabled and "开启" or "关闭")
end)
local ok, err = pcall(sync)
if not ok then
    print("[Ministro] 初始化失败，将重试", tostring(err))
    requestSave()
end
