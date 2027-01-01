-- lua tools/ministro-test.lua (工作目录为仓库根)
local function signal()
    local handlers = {}
    return {
        Connect = function(_, callback)
            local conn = { Disconnect = function(self) handlers[self] = nil end }
            handlers[conn] = callback
            return conn
        end,
        fire = function(_, ...) for _, handler in pairs(handlers) do handler(...) end end,
        size = function()
            local n = 0
            for _ in pairs(handlers) do n = n + 1 end
            return n
        end
    }
end
local function node(id,name)
    return {ID=id, Name=name, ClassType="SandboxNode", children={},
        GetChildren=function(n) return n.children end,
        ChildAdded=signal(), ChildRemoved=signal(), AttributeChanged=signal()}
end
local time, id, updates, data, fail = 0, "123", 0
local run = {RenderStepped=signal(), IsServer=function() return false end,
    CurrentMilliSecondTimeStamp=function() return time end, GetCurMapOwid=function() return id end}
local function step(t) time=t; run.RenderStepped:fire() end
local root,a,b,c = node(1,"game"),node(2,"A"),node(3,"B"),node(4,"C")
root.children={a,b}
root.GetService=function()return run end
local dir = "ministro-src/ministro/"
local json = dofile(dir .. "ministro/dkjson.lua")
local env = setmetatable({game=root, _G={}, os={}, script={dkjson=json}, io={
    open=function()
        if fail then return nil, "simulated write failure" end
        return { write=function(_,text) data=assert(json.decode(text));updates=updates+1;return true end,
            close=function() return true end }
    end
},plugin={AddContextMenuButton=function() return {Click=signal()} end},require=function(v)return v end}, {__index=_G})
local function start()
    env.script.TimerMgr=assert(loadfile(dir.."ministro/TimerMgr.lua","t",env))()
    assert(loadfile(dir.."ministro.lua","t",env))()
end
start()
assert(updates==1 and data.maps[id].root.children[1].name=="A")
a.children={c}
a.ChildAdded:fire(c)
step(50)
c.Name="new"
step(101)
assert(updates==2 and data.maps[id].root.children[1].children[1].name=="new")
b.children={c}; a.children={}
b.ChildAdded:fire(c); a.ChildRemoved:fire(c)
step(205)
assert(#data.maps[id].root.children[1].children==0 and c.ChildAdded:size()==1)
c.Name="renamed"
c.AttributeChanged:fire("Name")
step(310)
assert(data.maps[id].root.children[2].children[1].name=="renamed")
b.children={}
b.ChildRemoved:fire(c)
step(415)
assert(c.ChildAdded:size()==0)
start()
assert(a.ChildAdded:size()==1 and run.RenderStepped:size()==1)
local before=updates
fail=true
a.AttributeChanged:fire("Name")
step(530)
fail=false
step(760)
assert(updates==before)
step(1531)
assert(updates==before+1)
id="456"
step(2600)
step(2710)
assert(data.activeMapId==id and not data.maps["123"])
env._G.MinistroStop()
assert(run.RenderStepped:size()==0 and a.ChildAdded:size()==0)
print("Ministro OK")
