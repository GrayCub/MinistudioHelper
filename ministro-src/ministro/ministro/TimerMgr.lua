-- 单个防抖任务。连续编辑期间至少每 500ms 同步一次。
local run = game:GetService("RunService")
local function now()
    return run:CurrentMilliSecondTimeStamp()
end

return function(callback, checkMap)
    local first, due, retry, nextCheck = nil, nil, nil, 0
    local function request()
        local t = now()
        first = first or t
        due = math.min(t + 100, first + 500)
    end
    local function tick()
        local t = now()
        if t >= nextCheck then
            nextCheck = t + 1000
            if checkMap() then request() end
        end
        if not due or t < due or (retry and t < retry) then return end
        first, due, retry = nil, nil, nil
        local ok, err = pcall(callback)
        if not ok then
            print("[Ministro] 同步失败，稍后重试", tostring(err))
            retry = t + 1000
            due = retry
        end
    end
    local signal = run:IsServer() and run.Stepped or run.RenderStepped
    return request, signal:Connect(tick)
end
