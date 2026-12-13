/**
 * TTS still prints errors for failed obj.getObjects() even inside pcall.
 * Only probe object tags that are known containers (bags / decks / stacks).
 */
export const LUA_IS_CONTAINER = `
local function isContainerObject(o)
  local tag = tostring(o.tag or "")
  if tag == "Bag" or tag == "Infinite_Bag" or tag == "Deck" or tag == "DeckCustom" then
    return true
  end
  -- Custom_Model_Bag, Custom_Assetbundle_Bag, Custom_Model_Infinite_Bag, etc.
  if tag:find("Bag", 1, true) or tag:find("Deck", 1, true) then
    return true
  end
  return false
end
`;

/** Lua: return GUIDs of live bags/decks that currently hold at least one object. */
export const buildListContainerGuidsScript = (): string => `
${LUA_IS_CONTAINER}
local parents = {}
local all = getObjects()
for i = 1, #all do
  local o = all[i]
  if isContainerObject(o) then
    local ok, contained = pcall(function()
      return o.getObjects()
    end)
    if ok and type(contained) == "table" and #contained > 0 then
      parents[#parents + 1] = o.getGUID()
    end
  end
end
return JSON.encode(parents)
`;

/** Lua: find bag/container GUIDs whose contents include any of the target GUIDs. */
export const buildFindParentBagsScript = (nestedGuids: string[]): string => {
  const list = nestedGuids.map((g) => JSON.stringify(g)).join(",");
  return `
${LUA_IS_CONTAINER}
local want = {${list}}
local wantSet = {}
for _, g in ipairs(want) do
  wantSet[g] = true
end
local parents = {}
local all = getObjects()
for i = 1, #all do
  local o = all[i]
  if isContainerObject(o) then
    local ok, contained = pcall(function()
      return o.getObjects()
    end)
    if ok and type(contained) == "table" then
      for _, c in ipairs(contained) do
        local cg = c.guid or c.GUID
        if type(cg) == "string" and wantSet[cg] then
          parents[#parents + 1] = o.getGUID()
          break
        end
      end
    end
  end
end
return JSON.encode(parents)
`;
};
