---@meta
---@diagnostic disable: missing-fields

---@class Enum.Model : EnumValue<Enum.Model>
---@field Value Enum.Model
Enum.Model = {
    ---@type Enum.Model
    Plane = {}, -- Value = 1; 普通的3D面片
    ---@type Enum.Model
    Billboard = {}, -- Value = 2; 公告板，一直朝向摄像机，进大远小（3D渲染方式）
    ---@type Enum.Model
    AlwaysOnTop = {}, -- Value = 3; 公告板，一直朝向摄像机，一直保持大小（2D渲染方式）srptite3D目前还没支持2D渲染方式
}

